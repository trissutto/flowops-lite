import { MetaAdsService, falhasPorGrupo, janelasDeDias } from './meta-ads.service';

describe('janelasDeDias', () => {
  it('7 dias cabem em UMA janela — o cron continua sendo uma chamada por conta', () => {
    expect(janelasDeDias('2026-11-30', '2026-12-06', 7)).toEqual([
      { desde: '2026-11-30', ate: '2026-12-06' },
    ]);
  });

  it('período longo vira janelas seguidas, sem buraco e sem dia repetido', () => {
    const js = janelasDeDias('2026-10-15', '2026-12-06', 7);
    expect(js[0]).toEqual({ desde: '2026-10-15', ate: '2026-10-21' });
    expect(js[1].desde).toBe('2026-10-22');
    expect(js[js.length - 1].ate).toBe('2026-12-06');
    // Cada janela começa no dia seguinte ao fim da anterior.
    for (let i = 1; i < js.length; i += 1) {
      const fimAnterior = new Date(`${js[i - 1].ate}T00:00:00Z`).getTime();
      const inicio = new Date(`${js[i].desde}T00:00:00Z`).getTime();
      expect(inicio - fimAnterior).toBe(86_400_000);
    }
    // 53 dias em janelas de 7 = 8 janelas (7 cheias + 1 de 4 dias).
    expect(js).toHaveLength(8);
  });

  it('um dia só devolve a janela desse dia; fim antes do início devolve nada', () => {
    expect(janelasDeDias('2026-12-06', '2026-12-06', 7)).toEqual([
      { desde: '2026-12-06', ate: '2026-12-06' },
    ]);
    expect(janelasDeDias('2026-12-06', '2026-12-01', 7)).toEqual([]);
  });
});

describe('MetaAdsService.coletar', () => {
  const linha = (id: string, dia: string, gasto: string) => ({
    campaign_id: id,
    campaign_name: `Campanha ${id}`,
    date_start: dia,
    spend: gasto,
    impressions: '10',
    clicks: '2',
    actions: [{ action_type: 'landing_page_view', value: '1' }],
  });

  function montar(
    respostas: Array<{ ok?: boolean; status?: number; corpo: any }>,
    contas = '111',
  ) {
    const upsert = jest.fn().mockResolvedValue({});
    const prisma: any = { metaAdsGastoDia: { upsert } };
    const config: any = {
      get: (k: string) =>
        ({ META_ADS_TOKEN: 'tok', META_ADS_CONTAS: contas, META_ADS_CONTAS_LOJA: '' } as any)[k],
    };
    const saude: any = { registrarSucesso: jest.fn(), registrarFalha: jest.fn() };
    const fila = [...respostas];
    const fetchMock = jest.fn(async (_url: any, _init?: any) => {
      const r = fila.shift();
      if (!r) throw new Error('fetch chamado além do esperado');
      return {
        ok: r.ok ?? true,
        status: r.status ?? 200,
        json: async () => r.corpo,
        text: async () => JSON.stringify(r.corpo),
      } as any;
    });
    (global as any).fetch = fetchMock;
    return { service: new MetaAdsService(prisma, config, saude), upsert, fetchMock };
  }

  it('pagina pelo CURSOR — a 2ª página é gravada e a URL devolvida nunca é seguida', async () => {
    const { service, upsert, fetchMock } = montar([
      {
        corpo: {
          data: [linha('1', '2026-12-05', '10.50')],
          // URL de outro host de propósito: se o código a seguisse, o token ia junto.
          paging: { next: 'https://exemplo.invalid/roubo', cursors: { after: 'CURSOR2' } },
        },
      },
      { corpo: { data: [linha('2', '2026-12-06', '4.25')] } },
    ]);

    const n = await service.coletar(7);

    expect(n).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const segunda = new URL(String(fetchMock.mock.calls[1][0]));
    expect(segunda.origin).toBe('https://graph.facebook.com');
    expect(segunda.pathname).toBe('/v19.0/act_111/insights');
    expect(segunda.searchParams.get('after')).toBe('CURSOR2');
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0].create).toMatchObject({
      contaId: '111',
      campanhaId: '2',
      gasto: 4.25,
      chegadas: 1,
    });
  });

  it('recoleta longa pede o Meta em janelas de 7 dias', async () => {
    // 15 dias = 3 janelas (7 + 7 + 1), uma chamada cada (uma conta só).
    const { service, fetchMock } = montar([
      { corpo: { data: [] } },
      { corpo: { data: [] } },
      { corpo: { data: [] } },
    ]);

    await service.coletar(15);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const faixas = fetchMock.mock.calls.map((c: any[]) =>
      JSON.parse(new URL(String(c[0])).searchParams.get('time_range') as string),
    );
    // Janelas coladas: o início de uma é o dia seguinte ao fim da anterior.
    for (let i = 1; i < faixas.length; i += 1) {
      const fim = new Date(`${faixas[i - 1].until}T00:00:00Z`).getTime();
      const ini = new Date(`${faixas[i].since}T00:00:00Z`).getTime();
      expect(ini - fim).toBe(86_400_000);
    }
  });

  it('conta que falha não trava a outra — e o erro sobe dizendo quem falhou', async () => {
    // Duas contas, 15 dias = 3 janelas. A 111 responde sempre; a 222 dá 403 na
    // 1ª janela e não é tentada de novo: 3 chamadas da 111 + 1 da 222.
    const { service, upsert, fetchMock } = montar(
      [
        { corpo: { data: [linha('1', '2026-11-22', '5')] } },
        { ok: false, status: 403, corpo: { error: { message: 'sem ads_read' } } },
        { corpo: { data: [linha('1', '2026-11-29', '6')] } },
        { corpo: { data: [linha('1', '2026-12-06', '7')] } },
      ],
      '111,222',
    );

    await expect(service.coletar(15)).rejects.toThrow(
      /3 linha\(s\) gravada\(s\), mas 1 conta\(s\) falharam: .*Meta 403 na conta 222/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(upsert).toHaveBeenCalledTimes(3);
    const contasChamadas = fetchMock.mock.calls.map(
      (c: any[]) => new URL(String(c[0])).pathname.split('/')[2],
    );
    expect(contasChamadas).toEqual(['act_111', 'act_222', 'act_111', 'act_111']);
  });

  it('erro do Meta SOBE — recoleta que falha não finge que gravou', async () => {
    const { service } = montar([
      { ok: false, status: 400, corpo: { error: { message: 'token sem ads_read' } } },
    ]);

    await expect(service.coletar(7)).rejects.toThrow(/Meta 400 na conta 111/);
  });
});

/**
 * UM CARIMBO POR GRUPO DE CONTA (15/12/2026).
 *
 * O token trocado em 06/12 não tinha acesso à conta das lojas. O e-commerce
 * coletava toda hora, a conta de loja dava 403 — e o cron carimbava o Meta
 * INTEIRO como falho: a tela escondeu o ROAS do Meta por nove dias dizendo
 * "token vencido". A conta de loja nem entra no ROAS do site.
 */
describe('falhasPorGrupo', () => {
  it('separa o erro da conta de loja do e-commerce que coletou inteiro', () => {
    const falhas = new Map([['222', 'Error: Meta 403 na conta 222: (#200)']]);
    expect(falhasPorGrupo(falhas, ['111'], ['222'])).toEqual({
      ecommerce: null,
      loja: 'Error: Meta 403 na conta 222: (#200)',
    });
  });

  it('token vencido derruba os dois grupos — cada um com o erro das contas dele', () => {
    const falhas = new Map([
      ['111', 'Error: Meta 400 na conta 111: "code":190'],
      ['222', 'Error: Meta 400 na conta 222: "code":190'],
    ]);
    const r = falhasPorGrupo(falhas, ['111'], ['222']);
    expect(r.ecommerce).toContain('conta 111');
    expect(r.ecommerce).not.toContain('conta 222');
    expect(r.loja).toContain('conta 222');
  });

  it('sem falha nenhuma, os dois grupos estão de pé', () => {
    expect(falhasPorGrupo(new Map(), ['111'], ['222'])).toEqual({ ecommerce: null, loja: null });
  });
});

describe('MetaAdsService.cronColeta — a conta de loja não apaga o ROAS do site', () => {
  function montar(
    respostas: Array<{ ok?: boolean; status?: number; corpo: any }>,
    envs: { contas: string; loja: string },
  ) {
    const prisma: any = { metaAdsGastoDia: { upsert: jest.fn().mockResolvedValue({}) } };
    const config: any = {
      get: (k: string) =>
        ({ META_ADS_TOKEN: 'tok', META_ADS_CONTAS: envs.contas, META_ADS_CONTAS_LOJA: envs.loja } as any)[k],
    };
    const saude = { registrarSucesso: jest.fn(), registrarFalha: jest.fn() };
    const fila = [...respostas];
    (global as any).fetch = jest.fn(async () => {
      const r = fila.shift();
      if (!r) throw new Error('fetch chamado além do esperado');
      return {
        ok: r.ok ?? true,
        status: r.status ?? 200,
        json: async () => r.corpo,
        text: async () => JSON.stringify(r.corpo),
      } as any;
    });
    return { service: new MetaAdsService(prisma, config, saude as any), saude };
  }

  /** O erro de verdade de 15/12/2026, como o Graph devolve. */
  const SEM_ACESSO = {
    ok: false,
    status: 403,
    corpo: {
      error: {
        message: '(#200) Ad account owner has NOT grant ads_management or ads_read permission',
        type: 'OAuthException',
        code: 200,
      },
    },
  };

  it('o caso de 15/12: e-commerce coletou, loja deu 403 → meta DE PÉ, meta_loja falha', async () => {
    const { service, saude } = montar([{ corpo: { data: [] } }, SEM_ACESSO], {
      contas: '111',
      loja: '222',
    });

    await service.cronColeta();

    expect(saude.registrarSucesso).toHaveBeenCalledWith('meta');
    expect(saude.registrarFalha).toHaveBeenCalledTimes(1);
    const [grupo, erro] = saude.registrarFalha.mock.calls[0];
    expect(grupo).toBe('meta_loja');
    expect(erro).toContain('Meta 403 na conta 222');
    // Só o erro da conta, sem o "N linha(s) gravada(s)" que confundiria o motivo.
    expect(erro).not.toContain('linha(s)');
  });

  it('as duas contas coletaram → os dois grupos carimbam sucesso', async () => {
    const { service, saude } = montar([{ corpo: { data: [] } }, { corpo: { data: [] } }], {
      contas: '111',
      loja: '222',
    });

    await service.cronColeta();

    expect(saude.registrarSucesso.mock.calls.map((c: any[]) => c[0])).toEqual(['meta', 'meta_loja']);
    expect(saude.registrarFalha).not.toHaveBeenCalled();
  });

  it('e-commerce falhou → o espelho do ROAS continua acusando', async () => {
    const vencido = {
      ok: false,
      status: 400,
      corpo: { error: { message: 'Error validating access token', type: 'OAuthException', code: 190 } },
    };
    const { service, saude } = montar([vencido, vencido], { contas: '111', loja: '222' });

    await service.cronColeta();

    expect(saude.registrarSucesso).not.toHaveBeenCalled();
    expect(saude.registrarFalha.mock.calls.map((c: any[]) => c[0])).toEqual(['meta', 'meta_loja']);
  });

  it('sem conta de loja configurada, não inventa carimbo de loja', async () => {
    const { service, saude } = montar([{ corpo: { data: [] } }], { contas: '111', loja: '' });

    await service.cronColeta();

    expect(saude.registrarSucesso.mock.calls).toEqual([['meta']]);
    expect(saude.registrarFalha).not.toHaveBeenCalled();
  });
});
