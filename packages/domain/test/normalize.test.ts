import { describe, expect, it } from 'vitest';
import { DEFAULT_AMBIGUOUS_CLUBS, neutralizeNewsFrame, DEFAULT_INTENT_WORDS, expandAliases, matchTeams, isMatchResultQuestion, matchResultGuardQuestion, neutralizeSourceFrame, sourceFrameTopic, topicOverlap, addDays, digestWindowDays, isGreeting, sectionFromUrl, dayToEpoch, daysBetweenDays, describeDay, digestSection, futureDayOffset, isDigestRequest, isTimeSensitive, needsRewrite, normalizeQuestion } from '../src/normalize';
import { isUlid, ulid, ulidTime } from '../src/ulid';
import { hasMetaTalk, isAllowedUrl, startsWithNoCoverage, validateAnswerText, withoutClosingInvitation } from '../src/validators';
import { questionHash } from '../src/node';

describe('normalización', () => {
  it('iguala variantes de puntuación y mayúsculas', () => {
    expect(normalizeQuestion('¿Cuánto sube UTE?')).toBe('cuánto sube ute');
    expect(normalizeQuestion('cuanto sube UTE!!  ')).toBe('cuanto sube ute');
    expect(questionHash('¿Cuánto sube UTE?')).toBe(questionHash('cuánto sube ute'));
  });

  it('decide cuándo reescribir (6.4)', () => {
    expect(needsRewrite('¿y qué dijo el ministro?', false)).toBe(true);
    expect(needsRewrite('¿Qué medidas anunció el gobierno sobre el transporte esta semana?', false)).toBe(false);
    expect(needsRewrite('¿Qué medidas anunció el gobierno sobre eso esta semana?', false)).toBe(true);
    expect(needsRewrite('cualquier cosa', true)).toBe(true);
    // Sin historial, un tema suelto no se reescribe: lo resolvía el modelo inventando contexto.
    expect(needsRewrite('Valentina Cancela', false)).toBe(false);
    expect(needsRewrite('Ataque Facultad Medicina', false)).toBe(false);
    expect(needsRewrite('¿y eso?', false)).toBe(true);
  });

  it('convierte días de Montevideo a epoch', () => {
    expect(dayToEpoch('2026-09-11')).toBe(Math.floor(Date.parse('2026-09-11T03:00:00Z') / 1000));
  });
});

describe('ulid', () => {
  it('genera ids válidos y ordenables por tiempo', () => {
    const a = ulid(1_000_000);
    const b = ulid(2_000_000);
    expect(isUlid(a)).toBe(true);
    expect(ulidTime(a)).toBe(1_000_000);
    expect(a < b).toBe(true);
  });
});

describe('validadores de salida', () => {
  const hosts = ['www.elpais.com.uy', 'elpais.com.uy'];
  it('solo acepta URLs de El País', () => {
    expect(isAllowedUrl('https://www.elpais.com.uy/informacion/nota', hosts)).toBe(true);
    expect(isAllowedUrl('https://elpais.com/espana', hosts)).toBe(false);
    expect(isAllowedUrl('javascript:alert(1)', hosts)).toBe(false);
  });
  it('detecta meta-charla', () => {
    expect(hasMetaTalk('Según el fragmento, el dólar subió.')).toBe(true);
    expect(hasMetaTalk('Como IA no puedo opinar.')).toBe(true);
    // Vocabulario nuestro que se le escapó al modelo y llegó al lector el 15/9/2026.
    expect(hasMetaTalk('Los fragmentos disponibles hablan sobre el iPhone 18.')).toBe(true);
    expect(hasMetaTalk('Los fragmentos no mencionan ninguna colonia en Marte.')).toBe(true);
    // Uso legítimo: una nota puede citar un fragmento de un discurso.
    expect(hasMetaTalk('Leyó un fragmento del discurso de Orsi ante la Asamblea.')).toBe(false);
    expect(hasMetaTalk('El dólar cerró estable este viernes.')).toBe(false);
  });
  it('reporta párrafos y URLs ajenas', () => {
    const issues = validateAnswerText('a\n\nb\n\nc\n\nd https://google.com', { maxParagraphs: 3, allowedUrlHosts: hosts });
    expect(issues.map((issue) => issue.code)).toEqual(['too_many_paragraphs', 'foreign_url']);
  });
  it('reconoce la frase de sin cobertura', () => {
    expect(startsWithNoCoverage('El País no publicó sobre esto en los últimos días. Temas cercanos: …')).toBe(true);
    // El modelo suele reescribir la frase con el tema adentro: también cuenta como sin cobertura.
    expect(startsWithNoCoverage('El País no publicó sobre Diego Acosta y Lara en los últimos días.')).toBe(true);
    expect(startsWithNoCoverage('el pais no ha publicado notas sobre eso')).toBe(true);
    expect(startsWithNoCoverage('El País publicó que el femicida fue condenado a 10 años.')).toBe(false);
  });
});

describe('preguntas ancladas al presente', () => {
  it('reconoce las que dependen del día', () => {
    for (const q of [
      '¿Cómo va a estar el tiempo el finde?',
      '¿Cómo cerró el dólar hoy?',
      '¿Qué tiempo hace ahora en Montevideo?',
      '¿Llueve mañana?',
      '¿Qué pasó esta semana con el transporte?',
      '¿Cuál es el precio actual del boleto?',
      // No dicen "hoy", pero lo esperan (19/9/2026).
      '¿Cómo salió Peñarol?',
      '1. Cómo salió Peñarol contra Cerro?',
      '¿Cómo cerró el dólar?',
      '¿Quién ganó el clásico?',
      '¿A cuánto está la cotización del euro?',
    ]) expect(isTimeSensitive(q)).toBe(true);
  });

  it('no marca las preguntas sobre hechos pasados', () => {
    for (const q of [
      '¿Qué pasó con los trabajadores del Frigorífico Tacuarembó?',
      '¿Quién era Valentina Cancela?',
      '¿Qué dijo el MTOP sobre la reforma del transporte?',
    ]) expect(isTimeSensitive(q)).toBe(false);
  });

  it('mide el desfase en días entre hoy y la nota', () => {
    expect(daysBetweenDays('2026-09-13', '2026-09-04')).toBe(9);
    expect(daysBetweenDays('2026-09-13', '2026-09-13')).toBe(0);
    expect(daysBetweenDays('2026-09-13', 'nada')).toBe(0);
  });
});

describe('días futuros', () => {
  it('reconoce cuándo la pregunta pide un día que todavía no llegó', () => {
    expect(futureDayOffset('Tiempo para mañana')).toBe(1);
    expect(futureDayOffset('¿Y pasado mañana?')).toBe(2);
    expect(futureDayOffset('¿Qué se viene la próxima semana?')).toBe(1);
    // "esta mañana" y "de la mañana" son hoy, no mañana.
    expect(futureDayOffset('¿Qué pasó esta mañana?')).toBeUndefined();
    expect(futureDayOffset('El accidente de la mañana')).toBeUndefined();
    expect(futureDayOffset('¿Cómo está el tiempo hoy?')).toBeUndefined();
  });

  it('nombra los días con su fecha y suma días sin correrse', () => {
    expect(describeDay('2026-09-13')).toBe('domingo 13 de setiembre');
    expect(describeDay(addDays('2026-09-13', 1))).toBe('lunes 14 de setiembre');
    expect(addDays('2026-09-30', 1)).toBe('2026-10-01');
    expect(describeDay('nada')).toBe('nada');
  });
});

describe('isDigestRequest', () => {
  it('reconoce los pedidos de panorama del día', () => {
    for (const text of [
      'Haceme un resumen de las noticias del día de hoy',
      '¿Qué hay de nuevo hoy?',
      'resumen del día',
      'titulares',
      '¿Qué pasó hoy?',
      'Dame las últimas noticias',
      'portada',
    ]) {
      expect(isDigestRequest(text), text).toBe(true);
    }
  });

  it('toma las listas de la configuración: una palabra agregada alcanza', () => {
    const frase = 'La posta de hoy';
    expect(isDigestRequest(frase)).toBe(false);
    expect(
      isDigestRequest(frase, { ...DEFAULT_INTENT_WORDS, digestWords: [...DEFAULT_INTENT_WORDS.digestWords, 'la posta'] }),
    ).toBe(true);
    // Un verbo desconocido cuenta como tema hasta que se lo agrega a los marcadores de pedido.
    const conVerbo = { ...DEFAULT_INTENT_WORDS, digestWords: [...DEFAULT_INTENT_WORDS.digestWords, 'la posta'] };
    expect(isDigestRequest('Tirame la posta de hoy', conVerbo)).toBe(false);
    expect(
      isDigestRequest('Tirame la posta de hoy', { ...conVerbo, questionMarkers: [...conVerbo.questionMarkers, 'tirame'] }),
    ).toBe(true);
  });

  it('reconoce "qué está pasando" con y sin alcance geográfico', () => {
    for (const text of [
      'Que está pasando esta tarde?',
      '¿Qué está pasando esta tarde en Uruguay?',
      '¿Qué está pasando hoy?',
      '¿Qué hay hoy?',
      'Que pasa ahora?',
    ]) {
      expect(isDigestRequest(text), text).toBe(true);
    }
  });

  it('"actualidad" pide el panorama, aunque venga envuelto en un pedido', () => {
    for (const text of ['actualidad', 'Preguntá sobre actualidad...', 'Contame la actualidad', '¿Qué hay de actualidad?']) {
      expect(isDigestRequest(text), text).toBe(true);
    }
  });

  it('un ancla temporal sola ya pide el panorama', () => {
    for (const text of ['Uruguay hoy', 'Uruguay esta semana', 'hoy', 'esta semana', 'Montevideo hoy']) {
      expect(isDigestRequest(text), text).toBe(true);
    }
    expect(digestWindowDays('Uruguay esta semana')).toBe(7);
    expect(digestWindowDays('Uruguay hoy')).toBe(1);
  });

  it('no manda al panorama lo que tiene asunto propio aunque nombre el día', () => {
    for (const text of [
      '¿Qué está pasando en el puerto?',
      '¿Qué pasa ahora con el dólar?',
      '¿Qué pasó hoy con Peñarol?',
      '¿Qué hay de nuevo sobre la Udelar?',
      '¿Cuál es la actualidad del dólar?',
      'el dólar hoy',
      'Peñarol esta semana',
    ]) {
      expect(isDigestRequest(text), text).toBe(false);
    }
  });

  it('deja pasar las consultas que tienen tema propio', () => {
    for (const text of [
      'Resumen del partido de Peñarol',
      'resumen de las noticias de Peñarol',
      '¿Qué pasó con los trabajadores del Frigorífico Tacuarembó?',
      'Valentina Cancela',
      '¿Cómo va a estar el tiempo mañana?',
    ]) {
      expect(isDigestRequest(text), text).toBe(false);
    }
  });
});

describe('digestSection', () => {
  it('reconoce el pedido de una sección del diario', () => {
    const casos: [string, string][] = [
      ['Resumen de judiciales', 'judiciales'],
      ['resumen de judiciales', 'judiciales'],
      ['policiales', 'policiales'],
      ['Titulares de policiales', 'policiales'],
      ['¿Qué hay de nuevo en deportes?', 'deportes'],
      ['dame las últimas noticias de economía', 'economia'],
      ['en clave país', 'en clave pais'],
      ['novedades de espectáculos', 'espectaculos'],
    ];
    for (const [texto, esperado] of casos) {
      expect(digestSection(texto)?.names[0], texto).toBe(esperado);
      expect(isDigestRequest(texto), texto).toBe(true);
    }
  });

  it('no toma por sección la consulta que nombra una y pregunta por un tema', () => {
    for (const texto of [
      'Resumen de la política de vivienda',
      '¿Cómo está la economía uruguaya?',
      '¿Qué dijo el ministro de Salud sobre las vacunas?',
      'resumen del juicio a Penadés',
    ]) {
      expect(digestSection(texto), texto).toBeUndefined();
    }
  });

  it('las secciones salen de la configuración, no del código', () => {
    const texto = 'resumen de agro';
    expect(digestSection(texto)).toBeUndefined();
    const words = { ...DEFAULT_INTENT_WORDS, digestSections: [{ names: ['agro', 'campo'], match: ['informacion/agro'] }] };
    expect(digestSection(texto, words)?.match).toEqual(['informacion/agro']);
  });
});

describe('withoutClosingInvitation', () => {
  it('saca el cierre de cortesía, que no está en ninguna fuente', () => {
    expect(withoutClosingInvitation('La Cancillería pidió evitar el stand. Podés leer la nota completa en El País.')).toBe(
      'La Cancillería pidió evitar el stand.',
    );
    expect(withoutClosingInvitation('Texto.\n\nLeé la cobertura completa en El País.')).toBe('Texto.');
    expect(withoutClosingInvitation('Hubo paro. Seguí la cobertura en El País.')).toBe('Hubo paro.');
  });

  it('no toca lo que sí es información ni se come la respuesta entera', () => {
    expect(withoutClosingInvitation('Una nota de El País dice que subió el boleto.')).toBe('Una nota de El País dice que subió el boleto.');
    expect(withoutClosingInvitation('El País no publicó sobre esto en los últimos días.')).toBe('El País no publicó sobre esto en los últimos días.');
    expect(withoutClosingInvitation('Podés leer la nota completa en El País.')).toBe('Podés leer la nota completa en El País.');
  });
});

describe('isGreeting', () => {
  it('reconoce el saludo suelto', () => {
    for (const text of ['hola', 'Hola!', 'buenas', 'buenas buenas', '¿Cómo va?', 'buen día', 'Buenas tardes', 'que tal', 'Hey']) {
      expect(isGreeting(text), text).toBe(true);
    }
  });

  it('un saludo con pregunta adentro se responde normal', () => {
    for (const text of ['hola, ¿qué pasó en el puerto?', 'buenas, contame del dólar', '¿Cómo va el conflicto portuario?']) {
      expect(isGreeting(text), text).toBe(false);
    }
  });

  it('sale de la configuración, como el resto de las listas', () => {
    expect(isGreeting('qué hacele')).toBe(false);
    expect(isGreeting('qué hacele', { ...DEFAULT_INTENT_WORDS, greetings: [...DEFAULT_INTENT_WORDS.greetings, 'que hacele'] })).toBe(true);
  });
});

describe('secciones pedidas por su nombre', () => {
  it('reconoce el adjetivo, no solo el sustantivo', () => {
    const casos: [string, string][] = [
      ['Noticias sobre partidos políticos Uruguay', 'informacion/politica'],
      ['noticias políticas', 'informacion/politica'],
      ['noticias de política', 'informacion/politica'],
      ['noticias deportivas', 'ovacion'],
      ['noticias económicas de Uruguay', 'negocios'],
      ['temas sociales', 'informacion/sociedad'],
    ];
    for (const [texto, esperado] of casos) {
      expect(digestSection(texto)?.match[0], texto).toBe(esperado);
      expect(isDigestRequest(texto), texto).toBe(true);
    }
  });

  it('no confunde "partidos" de fútbol con la sección política', () => {
    for (const texto of ['los partidos de ayer', '¿Qué pasó en el partido de Peñarol?', 'partidos del fin de semana']) {
      expect(digestSection(texto), texto).toBeUndefined();
    }
  });

  it('una pregunta concreta sobre un partido no es un pedido de sección', () => {
    expect(digestSection('¿Qué dijo el Partido Nacional sobre el presupuesto?')).toBeUndefined();
    expect(isDigestRequest('¿Qué dijo el Partido Nacional sobre el presupuesto?')).toBe(false);
  });
});

describe('sectionFromUrl', () => {
  it('saca la subsección del camino, que es donde vive', () => {
    expect(sectionFromUrl('https://www.elpais.com.uy/informacion/politica/cancilleria-exhorto-a-legisladores')).toBe('informacion/politica');
    expect(sectionFromUrl('https://www.elpais.com.uy/opinion/la-clave/los-108-anos-de-el-pais')).toBe('opinion/la-clave');
    expect(sectionFromUrl('https://www.elpais.com.uy/mundo/argentina/milei-articula-politicas')).toBe('mundo/argentina');
    expect(sectionFromUrl('https://www.elpais.com.uy/ovacion/penarol-gano')).toBe('ovacion');
  });

  it('cae al valor de respaldo cuando la URL no dice nada', () => {
    expect(sectionFromUrl('https://www.elpais.com.uy/una-nota', 'informacion')).toBe('informacion');
    expect(sectionFromUrl('', 'informacion')).toBe('informacion');
    expect(sectionFromUrl('no-es-una-url', 'negocios')).toBe('negocios');
  });
});

describe('neutralizeSourceFrame', () => {
  it('saca al diario de sujeto y deja el tema', () => {
    expect(neutralizeSourceFrame('¿Qué dice El País sobre "Cancillería exhortó a legisladores"?')).toBe('¿Qué se sabe sobre "Cancillería exhortó a legisladores"?');
    expect(neutralizeSourceFrame('que publico el pais del clásico')).toBe('¿Qué se sabe sobre el clásico?');
    expect(neutralizeSourceFrame('¿Qué informó El País hoy sobre el dólar?')).toBe('¿Qué se sabe sobre el dólar?');
  });

  it('no toca preguntas sin ese marco ni las que piden la línea editorial', () => {
    for (const text of ['¿Qué pasó con el dólar?', '¿Qué opina El País del gobierno?', 'clima', '¿Qué se sabe sobre clima?']) {
      expect(neutralizeSourceFrame(text)).toBe(text);
    }
  });

  it('extrae el tema sin comillas para la búsqueda', () => {
    expect(sourceFrameTopic('¿Qué dice El País sobre "Cancillería exhortó a legisladores"?')).toBe('Cancillería exhortó a legisladores');
    expect(sourceFrameTopic('que publico el pais del clásico')).toBe('el clásico');
    expect(sourceFrameTopic('¿Qué pasó con el dólar?')).toBeUndefined();
  });
});

describe('topicOverlap', () => {
  it('reconoce la nota de la que salió la pregunta', () => {
    const titular = '¿Puedo hacer una llamada desde el avión? Lo que dice la normativa uruguaya';
    expect(topicOverlap('¿Puedo hacer una llamada?', titular)).toBeGreaterThanOrEqual(0.5);
    expect(topicOverlap('¿Qué se sabe sobre "Cancillería y Malvinas"?', 'Cancillería y Malvinas: Csukasi reconoció confusión')).toBeGreaterThanOrEqual(0.5);
  });

  it('no confunde rozar un tema con cubrirlo', () => {
    const nutricion = 'Por qué después de comer queremos algo dulce: hábito, hambre y placer';
    expect(topicOverlap('Dame una receta de torta de chocolate para esta noche', nutricion)).toBeLessThan(0.5);
    expect(topicOverlap('¿A qué le apuesto en el clásico?', 'Peñarol y Nacional juegan el domingo')).toBeLessThan(0.5);
  });

  it('devuelve 0 sin palabras con carga', () => {
    expect(topicOverlap('¿qué hay de esto?', 'Cualquier nota')).toBe(0);
    expect(topicOverlap('', 'Cualquier nota')).toBe(0);
  });
});

describe('apodos', () => {
  it('cambia el apodo por el nombre que usan las notas, sin importar acentos ni mayúsculas', () => {
    expect(expandAliases('Cuanto salió el manya?')).toBe('Cuanto salió el Peñarol?');
    expect(expandAliases('¿Ganó el Manyá?')).toBe('¿Ganó el Peñarol?');
    expect(expandAliases('¿Qué hicieron los bolsos?')).toBe('¿Qué hicieron los Nacional?');
    expect(expandAliases('¿Cuándo juega La Celeste?')).toBe('¿Cuándo juega la selección uruguaya?');
  });

  it('solo toma palabras enteras y deja en paz las lecturas ambiguas', () => {
    expect(expandAliases('¿Qué se manyaron los precios?')).toBe('¿Qué se manyaron los precios?');
    expect(expandAliases('¿Por qué el cielo está celeste?')).toBe('¿Por qué el cielo está celeste?');
    expect(expandAliases('¿Cómo salió el manya?', [])).toBe('¿Cómo salió el manya?');
  });
});

describe('preguntas por el resultado de un partido', () => {
  it('reconoce el habla de la tribuna', () => {
    for (const q of [
      '¿Cómo salió Peñarol?',
      '1. Cómo salió Peñarol?',
      'Cómo salió Peñarol contra Cerro?',
      'Cuanto salió el Peñarol?',
      '¿Cómo le fue a Nacional?',
      '¿Ganó Defensor?',
      '¿Cómo salió el clásico?',
      '¿Qué resultado sacó la Celeste?',
    ]) expect(isMatchResultQuestion(q), q).toBe(true);
  });

  it('no confunde un club con una palabra común ni un partido con otra cosa', () => {
    for (const q of [
      '¿Cómo salió el presupuesto nacional?',
      '¿Quién ganó las elecciones de Peñarol?',
      '¿Cómo cerró el dólar?',
      '¿Qué pasó con los trabajadores del Frigorífico Tacuarembó?',
      '¿Cómo está Peñarol?',
    ]) expect(isMatchResultQuestion(q), q).toBe(false);
  });
});

describe('la pregunta que mide el guardrail en un resultado', () => {
  it('dice sin vueltas qué se pregunta, con los equipos como los escribió el lector', () => {
    expect(matchResultGuardQuestion('Cuanto salió el Peñarol?')).toBe('¿Cuál fue el resultado del último partido de Peñarol?');
    expect(matchResultGuardQuestion('Cómo salió Peñarol esta tarde')).toBe('¿Cuál fue el resultado del último partido de Peñarol?');
    expect(matchResultGuardQuestion('cómo salió peñarol contra cerro?')).toBe('¿Cuál fue el resultado del último partido de Peñarol contra Cerro?');
    expect(matchResultGuardQuestion('¿Cómo salió el clásico?')).toBeUndefined();
  });
});

describe('clubes que el índice confunde con una palabra común', () => {
  it('reconoce a Nacional como club detrás de un artículo o preposición', () => {
    expect(matchTeams('que noticia hay hoy de nacional?', DEFAULT_AMBIGUOUS_CLUBS)).toEqual(['Nacional']);
    expect(matchTeams('¿Nacional ya tiene técnico?', DEFAULT_AMBIGUOUS_CLUBS)).toEqual(['Nacional']);
    expect(matchTeams('¿Qué dijo el técnico del Nacional?', DEFAULT_AMBIGUOUS_CLUBS)).toEqual(['Nacional']);
  });

  it('no toma por club al partido político, al adjetivo ni al plural', () => {
    for (const q of [
      '¿Qué dijo el Directorio del Partido Nacional?',
      'noticias nacionales de hoy',
      '¿Cómo viene el presupuesto nacional?',
      '¿Hay paro a nivel nacional?',
    ]) expect(matchTeams(q, DEFAULT_AMBIGUOUS_CLUBS), q).toEqual([]);
  });
});

describe('"¿qué noticias hay de X?"', () => {
  it('se pregunta como "¿qué se sabe sobre X?", conservando el hoy', () => {
    expect(neutralizeNewsFrame('que noticia hay hoy de nacional?')).toBe('¿Qué se sabe hoy sobre nacional?');
    expect(neutralizeNewsFrame('¿Qué novedades hay del Nacional?')).toBe('¿Qué se sabe sobre el Nacional?');
    expect(neutralizeNewsFrame('¿Cuáles son las últimas noticias sobre el puerto?')).toBe('¿Qué se sabe sobre el puerto?');
  });

  it('deja en paz los panoramas y las preguntas con otra forma', () => {
    expect(neutralizeNewsFrame('¿Qué noticias hay de hoy?')).toBe('¿Qué noticias hay de hoy?');
    expect(neutralizeNewsFrame('¿Qué pasó con el puerto?')).toBe('¿Qué pasó con el puerto?');
  });
});
