import { montarJornada, sanitizarDadosEvento, SiteMetricsService } from './site-metrics.service';

describe('sanitizarDadosEvento', () => {
  it('mantém apenas campos diagnósticos permitidos', () => {
    expect(sanitizarDadosEvento('checkout_error', {
      method: 'card', reason: 'api_rejected', email: 'cliente@exemplo.com', cardToken: 'segredo',
    })).toEqual({ method: 'card', reason: 'api_rejected' });
  });

  it('preserva a causa fechada sem persistir a mensagem do gateway', () => {
    expect(sanitizarDadosEvento('checkout_error', {
      method: 'card', reason: 'card_declined', gatewayMessage: 'do not honor', cpf: '123',
    })).toEqual({ method: 'card', reason: 'card_declined' });
  });

  it('descarta dados de eventos sem contrato diagnóstico', () => {
    expect(sanitizarDadosEvento('page_view', { email: 'cliente@exemplo.com' })).toBeUndefined();
  });

  it('limita valores para evitar payload e cardinalidade sem controle', () => {
    expect(sanitizarDadosEvento('add_to_cart_blocked', { reason: 'x'.repeat(200) }))
      .toEqual({ reason: 'x'.repeat(80) });
  });

  it('registra só seção e nome do campo inválido, nunca o valor', () => {
    expect(sanitizarDadosEvento('checkout_validation_error', {
      section: 'identification', field: 'cpf', value: '123.456.789-00',
    })).toEqual({ section: 'identification', field: 'cpf' });
  });

  /**
   * O UTM não pertence a evento nenhum — viaja em todos. Enquanto a lista era
   * só por evento, `page_view` não tinha entrada, `permitidos` era `[]` e a
   * campanha inteira era descartada em silêncio: o quadro "por campanha"
   * respondia "sem campanha" pra todo mundo e a cláusula que protege tráfego
   * pago do corte de robô (`dados ? 'campanha'`) era letra morta.
   */
  it('guarda a origem da visita em QUALQUER evento, inclusive page_view', () => {
    expect(sanitizarDadosEvento('page_view', {
      campanha: 'inverno26', canal: 'meta', midia: 'cpc', posicao: 'feed', utm_id: '123',
    })).toEqual({ campanha: 'inverno26', canal: 'meta', midia: 'cpc', posicao: 'feed', utm_id: '123' });
  });

  it('guarda a marca de clique pago junto com o diagnóstico do evento', () => {
    expect(sanitizarDadosEvento('add_to_cart_blocked', {
      reason: 'size_missing', pago: true, plataforma: 'google', campanha: 'inverno26',
    })).toEqual({ reason: 'size_missing', pago: 'true', plataforma: 'google', campanha: 'inverno26' });
  });

  it('guarda as REFs, que são lista e não passavam pelo filtro de escalar', () => {
    expect(sanitizarDadosEvento('view_item', { refs: ['VST-001', 'VST-002', 7, ''] }))
      .toEqual({ refs: ['VST-001', 'VST-002'] });
  });

  it('continua barrando PII mesmo quando ela vem junto da campanha', () => {
    expect(sanitizarDadosEvento('page_view', {
      campanha: 'inverno26', email: 'cliente@exemplo.com', cpf: '123', telefone: '11999999999',
    })).toEqual({ campanha: 'inverno26' });
  });
});

describe('montarJornada', () => {
  it('conta cada sessão apenas na etapa máxima e reconstrói etapas ausentes', () => {
    const jornada = montarJornada([
      { etapaMaxima: 0, pessoas: 2 },
      { etapaMaxima: 2, pessoas: 3 },
      { etapaMaxima: 5, pessoas: 1 },
    ]);

    expect(jornada[0]).toMatchObject({ chegaram: 6, avancaram: 4, abandonaram: 2 });
    expect(jornada[1]).toMatchObject({ chegaram: 4, avancaram: 4, abandonaram: 0 });
    expect(jornada[2]).toMatchObject({ chegaram: 4, avancaram: 1, abandonaram: 3 });
    expect(jornada[5]).toMatchObject({ chegaram: 1, avancaram: null, abandonaram: 0 });
  });

  it('não inventa percentuais quando a etapa não tem base', () => {
    const jornada = montarJornada([]);
    expect(jornada.every((linha) => linha.chegaram === 0)).toBe(true);
    expect(jornada.every((linha) => linha.taxaAvanco === null && linha.taxaPerda === null)).toBe(true);
  });

  it('soma grupos repetidos da mesma etapa sem perder pessoas', () => {
    const jornada = montarJornada([
      { etapaMaxima: 1, pessoas: 5 },
      { etapaMaxima: 1, pessoas: 2 },
      { etapaMaxima: 2, pessoas: 1 },
    ]);
    expect(jornada[1]).toMatchObject({ chegaram: 8, avancaram: 1, abandonaram: 7 });
  });
});

describe('jornadaCompra', () => {
  it('separa falha recuperada e Pix pendente sem inflar a jornada', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([
        { etapa_maxima: 0, pessoas: 2 },
        { etapa_maxima: 5, pessoas: 1 },
      ])
      .mockResolvedValueOnce([
        { evento: 'checkout_error', codigo: 'api_rejected', campo: null, pessoas: 2, ocorrencias: 3, recuperadas: 1 },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { sessoes_problema: 2, sessoes_recuperadas: 1, pix_pendente: 1 },
      ]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    const resultado = await service.jornadaCompra(new Date('2026-08-16T00:00:00-03:00'), new Date('2026-08-16T23:59:59-03:00'));

    expect(resultado.jornada[0]).toMatchObject({ chegaram: 3, avancaram: 1, abandonaram: 2 });
    expect(resultado.problemas[0]).toMatchObject({ pessoas: 2, ocorrencias: 3, recuperadas: 1 });
    expect(resultado.resumo).toMatchObject({ sessoesComProblema: 2, sessoesRecuperadas: 1, pixPendente: 1 });
    expect(String(query.mock.calls[1][0])).toContain("e.evento <> 'payment_retry'");
    expect(String(query.mock.calls[3][0])).toContain("NOT EXISTS");
    expect(String(query.mock.calls[3][0])).toContain("c.evento = 'purchase'");
  });

  /**
   * A REGRESSÃO QUE ESTE TESTE EXISTE PRA IMPEDIR (16/08/2026): a jornada
   * rodava sem o corte de robô que o `funil()` — logo acima dela na MESMA tela
   * — já aplicava. O topo do funil vinha inflado de varredura de catálogo
   * (cada página aberta por robô com JS vira uma sessão nova), e o quadro
   * "MAIOR PERDA" acusava 96% de abandono em "Produto visto" que era robô.
   */
  it('aplica o corte de robô e de sessão-de-gente em TODAS as queries da jornada', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.jornadaCompra(new Date(), new Date());

    expect(query).toHaveBeenCalledTimes(4);
    for (const [sql] of query.mock.calls) {
      expect(String(sql)).toContain('WITH gente AS (');
      expect(String(sql)).toMatch(/NOT \w+\.bot AND \w+\.session_id IN \(SELECT session_id FROM gente\)/);
    }
  });

  /**
   * CTE DECLARADA DUAS VEZES DERRUBA A TELA INTEIRA (16/08/2026).
   *
   * As CTEs desta tela são montadas por interpolação de constante, então uma
   * duplicata é sintaticamente invisível no TypeScript: compila, passa nos
   * testes que conferem CONTEÚDO da string, e o Postgres recusa a query só em
   * produção — `WITH query name "x" specified more than once`. Foi o que
   * aconteceu quando o segmento entrou na `jornadaCompra`: as quatro queries
   * nasceram com `segmento` declarada duas vezes e o endpoint do funil passou
   * a responder 500, deixando a tela com cara de dia sem movimento.
   *
   * Vale pra qualquer CTE, não só a do segmento: o risco é a montagem por
   * string, e ela não vai deixar de existir.
   */
  it('não declara a mesma CTE duas vezes em nenhuma query da tela', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);
    const seg = { trafego: 'pago' as const, plataforma: 'meta', campanha: 'c1' };

    await service.funil(new Date(), new Date(), seg);
    await service.jornadaCompra(new Date(), new Date(), seg);
    await service.diagnosticosFunil(new Date(), new Date(), seg);
    await service.alertasCheckout(new Date(), new Date(), seg);
    await service.trafegoDeLojas(new Date(), new Date(), seg);
    await service.segmentosDisponiveis(new Date(), new Date());

    expect(query.mock.calls.length).toBeGreaterThan(0);
    for (const [sql] of query.mock.calls) {
      // `nome AS (` só aparece em declaração de CTE — alias de coluna é
      // `AS nome`, e tabela derivada fecha com `) nome`, sem o AS.
      const nomes = [...String(sql).matchAll(/\b([a-z_]+) AS \(/g)].map((m) => m[1]);
      const repetidas = nomes.filter((n, i) => nomes.indexOf(n) !== i);
      expect(repetidas).toEqual([]);
    }
  });

  /**
   * `view_item` dispara sozinho no `useEffect` de montagem do BuyBox da PDP —
   * não é ação de ninguém. Enquanto ele contou como "sinal de gente", todo
   * scraper que abria uma peça era promovido a pessoa: "Produto visto" chegou
   * a 97% das sessões (419 de 432) e a perda da Visita caiu pra 3%. Se este
   * teste cair, o relatório volta a certificar robô como cliente exatamente
   * na etapa que ele precisa medir.
   */
  it('não aceita evento automático (page_view/view_item) como prova de que é gente', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.jornadaCompra(new Date(), new Date());

    for (const [sql] of query.mock.calls) {
      expect(String(sql)).toContain("evento NOT IN ('page_view','view_item')");
      expect(String(sql)).not.toContain("evento <> 'page_view'");
    }
  });

  /**
   * Rejeição relâmpago de tráfego pago é o sintoma nº 1 de anúncio prometendo
   * o que a página não entrega (dono, 16/08). Se a régua apagar essa sessão
   * como robô, a tela esconde dinheiro sendo queimado — o pior tipo de erro de
   * medição que existe. Clique em anúncio é ação humana por definição.
   */
  it('nunca corta quem chegou por link identificado, mesmo sem rolar nem ficar 3s', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.jornadaCompra(new Date(), new Date());

    for (const [sql] of query.mock.calls) {
      expect(String(sql)).toContain("dados ? 'campanha' OR dados ? 'canal'");
      // `midia` vale 'direct' pra todo mundo sem referrer — usá-la aqui
      // devolveria o robô inteiro pra dentro da conta.
      expect(String(sql)).not.toContain("dados ? 'midia'");
    }
  });

  it('corta robô também no diagnóstico e no alerta de checkout da mesma tela', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.diagnosticosFunil(new Date(), new Date());
    await service.alertasCheckout(new Date(), new Date());

    for (const [sql] of query.mock.calls) {
      expect(String(sql)).toContain('WITH gente AS (');
      expect(String(sql)).toContain('IN (SELECT session_id FROM gente)');
    }
  });

  it('não cria maior perda nem alerta de amostra quando não há sessões', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    const resultado = await service.jornadaCompra(new Date(), new Date());

    expect(resultado.resumo.maiorPerda).toBeNull();
    expect(resultado.resumo.amostraPequena).toBe(true);
    expect(resultado.jornada.every((linha) => linha.chegaram === 0)).toBe(true);
  });
});

/**
 * O ANÚNCIO DE LOJAS QUE PASSOU A CAIR NA HOME (19/08/2026).
 *
 * O corte do funil era só por página de entrada (/lojas). Quando a campanha
 * "Tráfego Home / Nossas Lojas" passou a apontar pra home, ~700 sessões/dia
 * desse público entraram no funil do site e a conversão "caiu" pra 0,3%.
 * A regra passou a ter um segundo ramo: origem da sessão = campanha marcada
 * como "de lojas" ($6). Estes testes seguram três coisas: o ramo existe em
 * TODA query que declara `lojas`, a lista viaja como 6º bind (e só nelas —
 * bind sobrando derruba a query no Postgres), e o padrão cobre a campanha
 * que motivou tudo enquanto o dono não salva a própria lista.
 */
describe('campanhas de lojas (anúncio de lojas fora do funil)', () => {
  const de = new Date('2026-08-19T00:00:00-03:00');
  const ate = new Date('2026-08-19T23:59:59-03:00');
  const seg = { trafego: null, plataforma: null, campanha: null };
  const lojas = ['|SITE NOVO| Tráfego Home / Nossas Lojas'];

  it('toda query com a CTE `lojas` casa a origem da sessão com a lista e recebe ela como $6', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.funil(de, ate, seg, lojas);
    await service.jornadaCompra(de, ate, seg, lojas);
    await service.trafegoDeLojas(de, ate, seg, lojas);

    expect(query.mock.calls.length).toBeGreaterThanOrEqual(8);
    for (const chamada of query.mock.calls) {
      const sql = String(chamada[0]);
      expect(sql).toContain('lojas AS (');
      expect(sql).toContain("o.campanha = ANY($6::text[])");
      // O rótulo da tela pode vir do espelho do Meta, não do UTM — os dois casam.
      expect(sql).toContain('g.nome = ANY($6::text[])');
      // Mesmo critério de origem da cascata: primeiro evento com canal.
      expect(sql).toContain("ORDER BY session_id, (dados->>'canal') IS NULL, criado_em");
      expect(chamada.length).toBe(7); // sql + $1..$6
      expect(chamada[6]).toEqual(lojas);
    }
  });

  it('query sem a CTE `lojas` continua com 5 binds — parâmetro sobrando é erro no Postgres', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    await service.diagnosticosFunil(de, ate, seg);
    await service.alertasCheckout(de, ate, seg);

    for (const chamada of query.mock.calls) {
      expect(String(chamada[0])).not.toContain('$6');
      expect(chamada.length).toBe(6); // sql + $1..$5
    }
  });

  it('sem lista salva, o padrão é a campanha que motivou a regra; lista salva substitui por inteiro', async () => {
    const semConfig = new SiteMetricsService({
      $queryRawUnsafe: jest.fn(),
      appConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    } as any);
    expect(await semConfig.campanhasDeLojas()).toEqual(['|SITE NOVO| Tráfego Home / Nossas Lojas']);

    const comConfig = new SiteMetricsService({
      $queryRawUnsafe: jest.fn(),
      appConfig: { findUnique: jest.fn().mockResolvedValue({ valueJson: JSON.stringify(['Outra campanha']) }) },
    } as any);
    expect(await comConfig.campanhasDeLojas()).toEqual(['Outra campanha']);

    // Lista vazia salva = "nenhuma": o padrão não volta por baixo dos panos.
    const vazia = new SiteMetricsService({
      $queryRawUnsafe: jest.fn(),
      appConfig: { findUnique: jest.fn().mockResolvedValue({ valueJson: '[]' }) },
    } as any);
    expect(await vazia.campanhasDeLojas()).toEqual([]);
  });

  it('salvar limpa vazios e repetidos e grava a lista inteira', async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const service = new SiteMetricsService({ $queryRawUnsafe: jest.fn(), appConfig: { upsert } } as any);

    const salvo = await service.salvarCampanhasDeLojas([' A ', '', 'B', 'A', null]);

    expect(salvo).toEqual(['A', 'B']);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'site_metrics.campanhas_de_lojas' },
      update: { valueJson: JSON.stringify(['A', 'B']) },
    }));
  });
});

describe('montarJornada', () => {
  it('conta cada sessão apenas na etapa máxima e reconstrói etapas ausentes', () => {
    const jornada = montarJornada([
      { etapaMaxima: 0, pessoas: 2 },
      { etapaMaxima: 2, pessoas: 3 },
      { etapaMaxima: 5, pessoas: 1 },
    ]);

    expect(jornada[0]).toMatchObject({ chegaram: 6, avancaram: 4, abandonaram: 2 });
    expect(jornada[1]).toMatchObject({ chegaram: 4, avancaram: 4, abandonaram: 0 });
    expect(jornada[2]).toMatchObject({ chegaram: 4, avancaram: 1, abandonaram: 3 });
    expect(jornada[5]).toMatchObject({ chegaram: 1, avancaram: null, abandonaram: 0 });
  });

  it('não inventa percentuais quando a etapa não tem base', () => {
    const jornada = montarJornada([]);
    expect(jornada.every((linha) => linha.chegaram === 0)).toBe(true);
    expect(jornada.every((linha) => linha.taxaAvanco === null && linha.taxaPerda === null)).toBe(true);
  });

  it('soma grupos repetidos da mesma etapa sem perder pessoas', () => {
    const jornada = montarJornada([
      { etapaMaxima: 1, pessoas: 5 },
      { etapaMaxima: 1, pessoas: 2 },
      { etapaMaxima: 2, pessoas: 1 },
    ]);
    expect(jornada[1]).toMatchObject({ chegaram: 8, avancaram: 1, abandonaram: 7 });
  });
});

describe('jornadaCompra', () => {
  it('separa falha recuperada e Pix pendente sem inflar a jornada', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([
        { etapa_maxima: 0, pessoas: 2 },
        { etapa_maxima: 5, pessoas: 1 },
      ])
      .mockResolvedValueOnce([
        { evento: 'checkout_error', codigo: 'api_rejected', campo: null, pessoas: 2, ocorrencias: 3, recuperadas: 1 },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { sessoes_problema: 2, sessoes_recuperadas: 1, pix_pendente: 1 },
      ]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    const resultado = await service.jornadaCompra(new Date('2026-08-16T00:00:00-03:00'), new Date('2026-08-16T23:59:59-03:00'));

    expect(resultado.jornada[0]).toMatchObject({ chegaram: 3, avancaram: 1, abandonaram: 2 });
    expect(resultado.problemas[0]).toMatchObject({ pessoas: 2, ocorrencias: 3, recuperadas: 1 });
    expect(resultado.resumo).toMatchObject({ sessoesComProblema: 2, sessoesRecuperadas: 1, pixPendente: 1 });
    expect(String(query.mock.calls[1][0])).toContain("e.evento <> 'payment_retry'");
    expect(String(query.mock.calls[3][0])).toContain("NOT EXISTS");
    expect(String(query.mock.calls[3][0])).toContain("c.evento = 'purchase'");
  });

  it('não cria maior perda nem alerta de amostra quando não há sessões', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);

    const resultado = await service.jornadaCompra(new Date(), new Date());

    expect(resultado.resumo.maiorPerda).toBeNull();
    expect(resultado.resumo.amostraPequena).toBe(true);
    expect(resultado.jornada.every((linha) => linha.chegaram === 0)).toBe(true);
  });
});

/**
 * O DINHEIRO DO GOOGLE NA CASCATA (22/08/2026).
 *
 * O Google era a metade cega do relatório: sessão aparecia, dinheiro não. E o
 * pouco que aparecia estava errado — a receita de um `utm_id` era espalhada
 * por CADA grafia de UTM daquela campanha e somada de novo pela tela.
 */
describe('gasto e receita por campanha', () => {
  const sqlDaCascata = async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);
    await service.segmentosDisponiveis(new Date(), new Date());
    return String(query.mock.calls[0][0]);
  };

  it('soma os DOIS espelhos de anúncio, não só o do Meta', async () => {
    const sql = await sqlDaCascata();
    expect(sql).toContain('FROM meta_ads_gasto_dia');
    expect(sql).toContain('FROM google_ads_gasto_dia');
    expect(sql).toContain('UNION ALL');
  });

  /**
   * A receita entra só na linha de POSTO 1 do `utm_id`. Sem isso, campanha que
   * chega com o UTM escrito de dois jeitos aparece com a receita inteira em
   * cada linha — foi o mesmo R$ 210 em "Google" e em
   * "Google_Shopping_Novidades_Petter" no mesmo dia, inflando o total da tela.
   */
  it('não deixa a mesma receita cair em duas linhas do mesmo utm_id', async () => {
    const sql = await sqlDaCascata();
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY s.utm_id');
    expect(sql).toMatch(/CASE WHEN s\.posto = 1 THEN COALESCE\(r\.receita, 0\)/);
    expect(sql).toMatch(/CASE WHEN s\.posto = 1 THEN COALESCE\(g\.gasto, 0\)/);
  });

  /**
   * Conversão do Meta é NULL de propósito (não coletamos), e do Google é
   * número. Trocar o `SUM` por `COALESCE(SUM(...), 0)` aqui faria a tela
   * afirmar "o Meta converteu zero" — que é mentira, não ausência.
   */
  it('deixa a conversão da plataforma chegar nula quando ela não reporta', async () => {
    const sql = await sqlDaCascata();
    expect(sql).toContain('NULL::numeric AS conversoes');
    expect(sql).not.toContain('COALESCE(SUM(conversoes)');
  });

  /**
   * A LISTA E O FILTRO TÊM QUE FALAR A MESMA LÍNGUA.
   *
   * A tela oferece "google" como opção porque a lista normalizou o UTM torto
   * (`Google_Shopping_Novidades_Petter` no `utm_source`). Se o filtro não
   * normalizar igual, clicar na opção devolve relatório vazio — a pior falha
   * possível aqui, porque parece "não teve movimento" e não "filtro quebrado".
   */
  it('normaliza a plataforma do mesmo jeito na lista e no filtro', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);
    const seg = { trafego: 'pago' as const, plataforma: 'google', campanha: null };

    await service.segmentosDisponiveis(new Date(), new Date());
    await service.funil(new Date(), new Date(), seg);

    for (const [sql] of query.mock.calls) {
      expect(String(sql)).toContain("lower(COALESCE(plataforma, canal)) LIKE '%google%'");
    }
  });
});

/**
 * COMO A FOLHA DE TAMANHOS TERMINA + TOQUE NO ESGOTADO (07/12).
 *
 * Os dois eventos nasceram pra responder o que a medição de 14 dias não
 * conseguiu: 162 das 301 que bateram na trava do tamanho não tocaram em
 * número nenhum. Se o campo for podado aqui, o evento chega sem motivo e a
 * tela mostra "sem_codigo" — a mesma poda muda do UTM e do results_count.
 */
describe('folha de tamanhos e tamanho esgotado', () => {
  it('guarda o motivo do fechamento da folha e nada além', () => {
    expect(
      sanitizarDadosEvento('size_sheet_closed', { reason: 'backdrop', email: 'ela@exemplo.com', size: '52' }),
    ).toEqual({ reason: 'backdrop' });
  });

  it('guarda o tamanho e em qual grade foi o toque no esgotado', () => {
    expect(sanitizarDadosEvento('size_unavailable_click', { size: '52', origem: 'folha', reason: 'x' })).toEqual({
      size: '52',
      origem: 'folha',
    });
  });

  it('guarda por onde a peça entrou na sacola (barra, botão ou folha)', () => {
    expect(sanitizarDadosEvento('add_to_cart', { origem: 'folha' })).toEqual({ origem: 'folha' });
  });

  it('o diagnóstico da tela lista os dois eventos novos', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);
    await service.diagnosticosFunil(new Date(), new Date());
    const sql = String(query.mock.calls[0][0]);
    expect(sql).toContain("'size_sheet_closed'");
    expect(sql).toContain("'size_unavailable_click'");
  });
});

/**
 * CLIQUE DO FACEBOOK SEM CAMPANHA NÃO É ANÚNCIO (07/12).
 *
 * O site carimbava `pago=true` em toda visita com `fbclid`, e o Facebook
 * pendura `fbclid` em todo link de saída. As linhas antigas continuam no
 * banco com o carimbo — a correção tem que valer na LEITURA também, nas duas
 * queries que classificam a sessão (a lista de segmentos e o filtro). Se uma
 * delas ficar com a regra velha, a tela oferece um "pago · meta" que o filtro
 * não encontra, ou o contrário.
 */
describe('clique do Meta sem campanha deixa de ser pago na leitura', () => {
  const sqls = async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new SiteMetricsService({ $queryRawUnsafe: query } as any);
    const seg = { trafego: 'pago' as const, plataforma: 'meta', campanha: null };
    await service.segmentosDisponiveis(new Date(), new Date());
    await service.funil(new Date(), new Date(), seg);
    return query.mock.calls.map(([sql]) => String(sql));
  };

  it('a lista de segmentos e o filtro aplicam a MESMA regra', async () => {
    const todas = await sqls();
    expect(todas.length).toBeGreaterThan(1);
    for (const sql of todas) {
      expect(sql).toContain("= 'meta'");
      expect(sql).toMatch(/->>'campanha'\) IS NULL AND \((e\.)?dados->>'utm_id'\) IS NULL/);
      // A regra velha, solta, não pode ter sobrado em lugar nenhum.
      expect(sql).not.toMatch(/COALESCE\((e\.)?dados->>'pago', 'false'\) = 'true' AS pago/);
    }
  });

  it('mídia paga declarada continua paga mesmo sem campanha', async () => {
    for (const sql of await sqls()) {
      expect(sql).toContain("!~* '^(cpc|ppc|paid|paid_social|paidsocial|paid-social)$'");
    }
  });

  it('sessão sem canal mas com plataforma não cai em "direto"', async () => {
    for (const sql of await sqls()) {
      expect(sql).toMatch(/COALESCE\((e\.)?dados->>'canal', (e\.)?dados->>'plataforma'\)\s+AS canal/);
    }
  });
});
