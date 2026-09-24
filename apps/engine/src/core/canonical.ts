import type { Config, ModelCall, OutdatedNotice, RetrievedChunk, SourceItem, TokenUsage } from '@pelp/domain';
import {
  NO_COVERAGE_MESSAGE,
  UNVERIFIED_MESSAGE,
  addDays,
  daysBetweenDays,
  describeDay,
  foldAccents,
  futureDayOffset,
  isTimeSensitive,
  sanitizeSources,
  startsWithNoCoverage,
  validateAnswerText,
  withoutClosingInvitation,
} from '@pelp/domain';
import { costUsd, parseJsonObject, sourcesFromChunks } from '@pelp/bedrock';
import { buildCanonicalUserMessage, getCanonicalStrictSuffix, getPrompt } from '@pelp/prompts';
import type { GroundingCheck, GuardrailGateway, ModelGateway, RetrieverGateway } from './gateways';
import type { Logger } from './log';

export interface CanonicalDeps {
  models: ModelGateway;
  retriever: RetrieverGateway;
  guard: GuardrailGateway;
  log: Logger;
  /**
   * Corrige los fragmentos contra el índice del corpus antes de usarlos. La metadata del índice
   * vectorial es tan fresca como la última ingestión de Bedrock, que es asincrónica: el 14/9/2026
   * una nota corregida a las 23:22 seguía apareciendo con la fecha vieja a las 23:39. Y esa fecha
   * no solo se le muestra al lector: decide el aviso de desfase temporal.
   */
  enrichChunks?: (chunks: RetrievedChunk[]) => Promise<RetrievedChunk[]>;
}

export interface CanonicalInput {
  /** Pregunta autónoma (tras reescritura), como la ve el modelo y el filtro de relevancia. */
  question: string;
  /**
   * Lo que va al índice vectorial. Cuando el lector escribe un tema suelto ("clima"), la pregunta
   * se envuelve ("¿Qué se sabe sobre clima?") para que el modelo y el filtro de relevancia la
   * entiendan; al índice va el tema pelado. Medido el 15/9/2026 con el envoltorio de entonces
   * ("¿Qué publicó El País sobre…?"): "El País cumple 108 años" salía primera o segunda para
   * clima, tiempo hoy, Frigorífico Tacuarembó, Expo Prado y dólar; con el tema pelado, la nota
   * correcta salía primera en las seis. Si falta, se usa `question`.
   */
  retrievalQuery?: string;
  today: string;
  model: string;
  config: Config;
  now: Date;
  abortSignal?: AbortSignal;
  /** Pedido de panorama: fragmentos del día ya elegidos, en vez de búsqueda semántica. */
  digest?: { chunks: RetrievedChunk[]; notice: string };
  /**
   * Los fragmentos van del más nuevo al más viejo. Para "¿Cómo salió Peñarol?": con la crónica
   * del 20/9 y la del 14/9 a la vista, Nova Pro contaba el partido viejo (24/9/2026).
   */
  newestFirst?: boolean;
  /**
   * La pregunta contra la que el guardrail mide relevancia, si difiere de la que ve el modelo: la
   * aclaración "(pregunta por el resultado…)" es para el modelo, no parte de lo que se preguntó.
   */
  guardQuestion?: string;
}

export interface CanonicalOutcome {
  answer: string;
  hadCoverage: boolean;
  sources: SourceItem[];
  usedChunks: number[];
  groundingScore?: number;
  relevanceScore?: number;
  chunks: RetrievedChunk[];
  calls: ModelCall[];
  groundingFailed: boolean;
  retried: boolean;
  widened: boolean;
  /** Hay cobertura pero el resumen no pasó el verificador: se entrega el pie a las notas. */
  unverified?: boolean;
  /** El resumen descartado. Sin esto no hay forma de saber por qué falló el sustento. */
  unverifiedAnswer?: string;
}

interface CanonicalJson {
  answer?: unknown;
  usedChunks?: unknown;
  hadCoverage?: unknown;
}

function asIndexes(value: unknown, max: number): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const item of value) {
    const index = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(index) && index >= 1 && index <= max && !out.includes(index)) out.push(index);
  }
  return out;
}

export function noCoverageOutcome(chunks: RetrievedChunk[], config: Config, extras: Partial<CanonicalOutcome> = {}): CanonicalOutcome {
  const related = sanitizeSources(sourcesFromChunks(chunks, undefined), config.guardrails.allowedUrlHosts).slice(0, 2);
  return {
    answer: NO_COVERAGE_MESSAGE,
    hadCoverage: false,
    sources: related,
    usedChunks: [],
    chunks,
    calls: [],
    groundingFailed: false,
    retried: false,
    widened: false,
    ...extras,
  };
}


/**
 * Salida cuando el sustento falla dos veces: no es "no publicó". Se nombra la cobertura que sí
 * existe y se entregan las notas, que es lo único que se puede afirmar sin verificar.
 */
export function unverifiedOutcome(chunks: RetrievedChunk[], config: Config, extras: Partial<CanonicalOutcome> = {}): CanonicalOutcome {
  const sources = sanitizeSources(sourcesFromChunks(chunks, undefined), config.guardrails.allowedUrlHosts).slice(0, config.answering.maxSources);
  if (!sources.length) return noCoverageOutcome(chunks, config, extras);
  return {
    answer: UNVERIFIED_MESSAGE,
    hadCoverage: true,
    sources,
    usedChunks: [],
    chunks,
    calls: [],
    groundingFailed: true,
    retried: true,
    widened: false,
    unverified: true,
    ...extras,
  };
}

/** Desfase máximo tolerado (en días) para una pregunta anclada al presente. */
const STALE_DAYS = 1;

/**
 * Aviso para el prompt cuando la pregunta pide algo actual ("el finde", "hoy") y la nota más
 * nueva es vieja: sin esto el modelo daba el pronóstico del 4 de setiembre como si fuera el
 * de hoy. El aviso es un hecho, no una orden: la regla de qué hacer vive en el prompt.
 */
export function staleDateNotice(question: string, chunks: RetrievedChunk[], today: string): string | undefined {
  const dates = chunks.map((chunk) => chunk.date).filter((date): date is string => Boolean(date));
  if (!dates.length) return undefined;
  const newest = dates.reduce((a, b) => (a > b ? a : b));

  // Un día que todavía no llegó: el archivo no puede tenerlo, por más fresca que sea la nota.
  const offset = futureDayOffset(question);
  if (offset !== undefined) {
    const target = addDays(today, offset);
    if (newest < target) {
      // Sin afirmar que falten datos: una nota de hoy puede traer el pronóstico de mañana.
      return `Hoy es ${describeDay(today)} y la pregunta pide el ${describeDay(target)}. La nota más nueva sobre el tema se publicó el ${describeDay(newest)}.`;
    }
    return undefined;
  }

  if (!isTimeSensitive(question)) return undefined;
  const age = daysBetweenDays(today, newest);
  if (age <= STALE_DAYS) return undefined;
  const dias = age === 1 ? 'hace 1 día' : `hace ${age} días`;
  return `Hoy es ${describeDay(today)}. La pregunta pide información actual y la nota más reciente sobre el tema es del ${describeDay(newest)} (${dias}). No hay nada publicado después de esa fecha.`;
}

function newestDay(chunks: readonly { date?: string }[]): string | undefined {
  const dates = chunks.map((chunk) => chunk.date).filter((date): date is string => Boolean(date));
  return dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : undefined;
}

function oldestDay(chunks: readonly { date?: string }[]): string | undefined {
  const dates = chunks.map((chunk) => chunk.date).filter((date): date is string => Boolean(date));
  return dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : undefined;
}

/** "el lunes 14 de setiembre" o "entre el sábado 19 y el domingo 20 de setiembre". */
function whenPublished(items: readonly { date?: string }[]): string | undefined {
  const newest = newestDay(items);
  const oldest = oldestDay(items);
  if (!newest || !oldest) return undefined;
  return oldest === newest ? `el ${describeDay(newest)}` : `entre el ${describeDay(oldest)} y el ${describeDay(newest)}`;
}

/** Ordena del más nuevo al más viejo y renumera: el índice es el que el modelo cita. */
export function byNewest(chunks: RetrievedChunk[]): RetrievedChunk[] {
  return [...chunks]
    .sort((a, b) => b.date.localeCompare(a.date) || (a.index ?? 0) - (b.index ?? 0))
    .map((chunk, position) => ({ ...chunk, index: position + 1 }));
}

/**
 * Primera oración para una pregunta anclada al presente cuando lo citado es de otro día. El
 * prompt ya pide decirlo de entrada (regla 8), pero Nova Pro a veces cuenta el hecho sin la
 * fecha: el 19/9/2026 "¿Cómo salió Peñarol esta tarde?" se contestó con el partido del 13 como
 * si fuera de esa tarde, y el filtro de relevancia lo bajó a 0,01 con el sustento en 0,99. El
 * filtro tenía razón, faltaba decir de cuándo era; eso es un hecho del índice, no del modelo.
 *
 * Dice de cuándo son las notas citadas, no que sean lo último publicado: el 24/9/2026 la frase
 * decía "lo más reciente es del 14" con notas del 20 en el índice, porque el modelo había
 * elegido la vieja. Eso el motor no lo sabe; la fecha de lo citado sí.
 */
export function staleLead(question: string, chunks: RetrievedChunk[], today: string): string | undefined {
  if (futureDayOffset(question) !== undefined || !isTimeSensitive(question)) return undefined;
  const newest = newestDay(chunks);
  if (!newest) return undefined;
  if (daysBetweenDays(today, newest) <= STALE_DAYS) return undefined;
  // Sin "hace N días": la respuesta queda en caché y a medianoche la cuenta pasaría a ser falsa.
  return `Lo que sigue sale de lo publicado ${whenPublished(chunks)}.`;
}

/**
 * El aviso de "puede estar desactualizada" arriba de las fuentes. Se calcula al servir, no al
 * generar: la canónica queda una hora en caché y la edad de las notas cambia con el día.
 */
export function outdatedNotice(timeSensitive: boolean, sources: readonly SourceItem[], hadCoverage: boolean, today: string): OutdatedNotice | undefined {
  if (!timeSensitive || !sources.length) return undefined;
  const newest = newestDay(sources);
  if (!newest) return undefined;
  if (daysBetweenDays(today, newest) > STALE_DAYS) return { newest, detail: `${sources.length === 1 ? 'Publicada' : 'Publicadas'} ${whenPublished(sources)}.` };
  if (!hadCoverage) return { newest, detail: 'Todavía no hay una nota que conteste la pregunta.' };
  return undefined;
}

/** ¿La respuesta ya dice el día de la nota ("17 de setiembre", "17/9")? Entonces no hace falta la frase. */
export function mentionsDay(answer: string, day: string): boolean {
  const [, month, date] = day.split('-').map(Number);
  if (!month || !date) return false;
  const text = foldAccents(answer).replace(/septiembre/g, 'setiembre');
  const spelled = foldAccents(describeDay(day)).split(' ').slice(1).join(' ');
  return text.includes(spelled) || new RegExp(`(?<!\\d)${date}/0?${month}(?!\\d)`).test(text);
}

/**
 * Canónica (6.1, 6.2, 6.3): recuperación con filtro de recencia, generación JSON,
 * validadores de formato, grounding contextual y un reintento estricto.
 */
export async function generateCanonical(deps: CanonicalDeps, input: CanonicalInput): Promise<CanonicalOutcome> {
  const { config } = input;
  const calls: ModelCall[] = [];
  // Un pedido de panorama trae sus propios fragmentos (las notas del día): la búsqueda semántica
  // no sirve para "qué hay de nuevo" y devolvía notas sin relación con la consulta.
  const retrieval = input.digest
    ? { chunks: input.digest.chunks, widened: false }
    : await deps.retriever.retrieve({
        knowledgeBaseId: config.corpus.knowledgeBaseId,
        query: input.retrievalQuery ?? input.question,
        retrieval: config.answering.retrieval,
        maxSources: config.answering.maxSources,
        allowedUrlHosts: config.guardrails.allowedUrlHosts,
        now: input.now,
        abortSignal: input.abortSignal,
      });
  const enriched = deps.enrichChunks ? await deps.enrichChunks(retrieval.chunks) : retrieval.chunks;
  const chunks = input.newestFirst ? byNewest(enriched) : enriched;
  if (!chunks.length) {
    deps.log.info('retrieval.empty', { widened: retrieval.widened });
    return noCoverageOutcome([], config, { widened: retrieval.widened });
  }

  const system = getPrompt('canonical', config.prompts.canonical);
  const dateNotice = staleDateNotice(input.question, chunks, input.today);
  if (dateNotice) deps.log.info('canonical.stale_for_question', { today: input.today });
  const userText = buildCanonicalUserMessage(input.question, chunks, input.today, dateNotice, input.digest?.notice);
  const guardrail = { id: config.guardrails.bedrockGuardrailId, version: config.guardrails.bedrockGuardrailVersion };
  const validation = { maxParagraphs: config.answering.maxParagraphs, allowedUrlHosts: config.guardrails.allowedUrlHosts };

  const generate = async (strict: boolean, formatReminder: boolean) => {
    let systemText = system;
    if (strict) systemText += getCanonicalStrictSuffix(config.prompts.canonical);
    if (formatReminder) systemText += '\n\nRECORDATORIO DE FORMATO: devolvé únicamente el JSON pedido, sin viñetas, con máximo 3 párrafos.';
    const result = await deps.models.converse({
      modelId: input.model,
      system: systemText,
      userText,
      maxTokens: 900,
      temperature: 0,
      cacheSystem: true,
      abortSignal: input.abortSignal,
    });
    calls.push({ model: input.model, purpose: 'canonical', usage: result.usage, costUsd: costUsd(config.pricing, input.model, result.usage), latencyMs: result.latencyMs });
    const parsed = parseJsonObject<CanonicalJson>(result.text);
    if (!parsed || typeof parsed.answer !== 'string' || !parsed.answer.trim()) return undefined;
    return {
      answer: parsed.answer.trim(),
      usedChunks: asIndexes(parsed.usedChunks, chunks.length),
      hadCoverage: parsed.hadCoverage !== false && !startsWithNoCoverage(parsed.answer),
    };
  };

  let draft = await generate(false, false);
  let retried = false;
  if (!draft || validateAnswerText(draft.answer, validation).length) {
    deps.log.warn('canonical.format_retry', { parsed: Boolean(draft) });
    draft = await generate(false, true);
    retried = true;
    if (!draft || validateAnswerText(draft.answer, validation).length) {
      deps.log.warn('canonical.format_failed');
      return noCoverageOutcome(chunks, config, { calls, retried, widened: retrieval.widened });
    }
  }

  if (!draft.hadCoverage) {
    const related = sanitizeSources(sourcesFromChunks(chunks, draft.usedChunks), config.guardrails.allowedUrlHosts).slice(0, 2);
    const answer = startsWithNoCoverage(draft.answer) ? draft.answer : `${NO_COVERAGE_MESSAGE} ${draft.answer}`.trim();
    return { answer, hadCoverage: false, sources: related, usedChunks: draft.usedChunks, chunks, calls, groundingFailed: false, retried, widened: retrieval.widened };
  }

  // El grounding se mide contra TODOS los fragmentos recuperados, no solo los citados: los
  // modelos chicos citan índices de más o de menos y eso hundía el puntaje de respuestas
  // correctas (0,33 vs 0,77 en la misma respuesta). Las fuentes que ve el lector sí salen de
  // los índices citados.
  const groundingSources = () => chunks.map((chunk) => `${chunk.title}\n${chunk.text}`);

  // El cierre de cortesía no está en ninguna fuente y hundía el puntaje (0,97 → 0,63 medido
  // contra el guardrail): se mide el sustento de lo que se afirma, no de la invitación a leer.
  /**
   * El filtro de relevancia pregunta "¿este texto contesta esta pregunta?". Para una pregunta
   * concreta es una buena red; para un panorama es una pregunta mal planteada: se contesta por
   * amplitud y ninguna oración suelta repite el tema. Medido el 15/9/2026 con "Noticias sobre
   * partidos políticos Uruguay", un resumen correcto de cuatro notas dio sustento 0,97 y
   * relevancia 0,03, y el lector se quedaba sin resumen. El sustento, que es el que protege de
   * la invención, sigue mandando en los dos casos.
   */
  const blocked = (check: GroundingCheck): boolean =>
    input.digest ? Boolean(check.groundingBlocked ?? !check.passed) || check.blockedByContent : !check.passed;

  let grounding = await deps.guard.checkGrounding(
    guardrail,
    { question: input.guardQuestion ?? input.question, answer: withoutClosingInvitation(draft.answer), sources: groundingSources() },
    input.abortSignal,
  );
  // Solo la relevancia en contra, con el sustento bien y la pregunta pidiendo algo de hoy sobre
  // notas viejas: se le pone la fecha adelante y se vuelve a medir. Ver staleLead.
  // La fecha sale de las notas que la respuesta cita, no de todo lo recuperado: el 24/9/2026 la
  // frase dijo "del lunes 21" con la nota citada del 19, por un fragmento que nadie usó.
  const cited = (used: number[]) => (used.length ? chunks.filter((chunk) => chunk.index !== undefined && used.includes(chunk.index)) : chunks);
  const leadFor = (used: number[]) => (input.digest ? undefined : staleLead(input.question, cited(used), input.today));
  const lead = leadFor(draft.usedChunks);
  if (lead && grounding.relevanceBlocked && !grounding.groundingBlocked && !grounding.blockedByContent && !draft.answer.includes(lead)) {
    const dated = `${lead} ${draft.answer}`;
    if (!validateAnswerText(dated, validation).length) {
      const recheck = await deps.guard.checkGrounding(
        guardrail,
        { question: input.guardQuestion ?? input.question, answer: withoutClosingInvitation(dated), sources: groundingSources() },
        input.abortSignal,
      );
      deps.log.info('canonical.stale_lead', { passed: !blocked(recheck), grounding: recheck.grounding, relevance: recheck.relevance });
      if (!blocked(recheck)) {
        draft = { ...draft, answer: dated };
        grounding = recheck;
      }
    }
  }

  let groundingFailed = false;
  if (blocked(grounding)) {
    groundingFailed = true;
    deps.log.warn('canonical.grounding_retry', { grounding: grounding.grounding, relevance: grounding.relevance, blockedByContent: grounding.blockedByContent });
    deps.log.metric('GroundingFailed', 1);
    if (grounding.blockedByContent) return noCoverageOutcome(chunks, config, { calls, retried, groundingFailed, widened: retrieval.widened });
    const strict = await generate(true, false);
    retried = true;
    if (!strict || !strict.hadCoverage || validateAnswerText(strict.answer, validation).length) {
      // Sin cobertura en el reintento sí es "no publicó"; el resto es un resumen que no pudimos
      // respaldar, y ahí lo honesto es entregar las notas.
      return strict && !strict.hadCoverage
        ? noCoverageOutcome(chunks, config, { calls, retried, groundingFailed, widened: retrieval.widened })
        : unverifiedOutcome(chunks, config, {
            calls,
            retried,
            widened: retrieval.widened,
            unverifiedAnswer: (strict ?? draft).answer,
            ...(grounding.grounding !== undefined ? { groundingScore: grounding.grounding } : {}),
            ...(grounding.relevance !== undefined ? { relevanceScore: grounding.relevance } : {}),
          });
    }
    grounding = await deps.guard.checkGrounding(
      guardrail,
      { question: input.guardQuestion ?? input.question, answer: withoutClosingInvitation(strict.answer), sources: groundingSources() },
      input.abortSignal,
    );
    if (blocked(grounding)) {
      // Las dos métricas, no solo el sustento: el guardrail bloquea por cualquiera de las dos y
      // sin la relevancia en el log hay que adivinar cuál fue.
      deps.log.warn('canonical.grounding_failed_twice', { grounding: grounding.grounding, relevance: grounding.relevance });
      // Las dos métricas se guardan: sin la relevancia, la ficha decía "falta de sustento" con 0,95.
      return unverifiedOutcome(chunks, config, {
        calls,
        retried,
        widened: retrieval.widened,
        unverifiedAnswer: strict.answer,
        ...(grounding.grounding !== undefined ? { groundingScore: grounding.grounding } : {}),
        ...(grounding.relevance !== undefined ? { relevanceScore: grounding.relevance } : {}),
      });
    }
    draft = strict;
  }

  // La regla 8 pide decir de entrada de cuándo es lo publicado y el modelo a veces no lo hace:
  // "El dólar cerró en $ 40,23", con la nota del 17, el 19/9/2026. La fecha sale del índice, así
  // que se agrega acá, fuera de la medición del guardrail, que juzga lo que escribió el modelo.
  const finalLead = leadFor(draft.usedChunks);
  if (finalLead && !draft.answer.startsWith(finalLead) && !mentionsDay(draft.answer, newestDay(cited(draft.usedChunks)) ?? '')) {
    draft = { ...draft, answer: `${finalLead} ${draft.answer}` };
  }

  const sources = sanitizeSources(sourcesFromChunks(chunks, draft.usedChunks), config.guardrails.allowedUrlHosts).slice(0, config.answering.maxSources);
  if (!sources.length) {
    deps.log.warn('canonical.no_sources');
    return noCoverageOutcome(chunks, config, { calls, retried, groundingFailed, widened: retrieval.widened });
  }
  return {
    answer: draft.answer,
    hadCoverage: true,
    sources,
    usedChunks: draft.usedChunks,
    ...(grounding.grounding !== undefined ? { groundingScore: grounding.grounding } : {}),
    ...(grounding.relevance !== undefined ? { relevanceScore: grounding.relevance } : {}),
    chunks,
    calls,
    groundingFailed,
    retried,
    widened: retrieval.widened,
  };
}

export function sumUsage(calls: ModelCall[]): TokenUsage {
  return calls.reduce(
    (acc, call) => ({
      inputTokens: acc.inputTokens + call.usage.inputTokens,
      outputTokens: acc.outputTokens + call.usage.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + call.usage.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + call.usage.cacheWriteTokens,
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
}

export function sumCost(calls: ModelCall[]): number {
  return Math.round(calls.reduce((acc, call) => acc + call.costUsd, 0) * 1_000_000) / 1_000_000;
}
