import {
  chaveOrdemNovidade,
  decidirNovidade,
  decidirNovidadeDaPeca,
  fichaNovidade,
  fichaNovidadeCores,
  gravarNovidadeCores,
  instante,
  janelaNovidadeDias,
  lerNovidadeCores,
  recortarCoresDaNovidade,
} from './novidade-do-site';

const DIA = 24 * 60 * 60 * 1000;
/** Um "agora" fixo — 27/11/2026 12:00 em Brasília. */
const AGORA = new Date('2026-11-27T15:00:00.000Z').getTime();
const diasAtras = (n: number) => new Date(AGORA - n * DIA);

describe('janelaNovidadeDias', () => {
  it('sem env = 60 (dono, 16/08)', () => {
    expect(janelaNovidadeDias(undefined)).toBe(60);
  });
  it('aceita o número do Railway', () => {
    expect(janelaNovidadeDias('30')).toBe(30);
    expect(janelaNovidadeDias('45.9')).toBe(45);
  });
  it('valor torto cai no padrão em vez de esvaziar a vitrine', () => {
    // `NOVIDADE_DIAS=` vazio virava janela de 1 dia na conta antiga; `abc` virava NaN.
    expect(janelaNovidadeDias('')).toBe(60);
    expect(janelaNovidadeDias('abc')).toBe(60);
    expect(janelaNovidadeDias('0')).toBe(60);
    expect(janelaNovidadeDias('-5')).toBe(60);
  });
});

describe('instante', () => {
  it('lê Date, ISO e epoch; vazio ou inválido vira null, nunca NaN', () => {
    expect(instante(new Date(AGORA))).toBe(AGORA);
    expect(instante(new Date(AGORA).toISOString())).toBe(AGORA);
    expect(instante(AGORA)).toBe(AGORA);
    expect(instante(null)).toBeNull();
    expect(instante(undefined)).toBeNull();
    expect(instante('')).toBeNull();
    expect(instante('não é data')).toBeNull();
  });
});

describe('decidirNovidade — a porta automática (como era desde 13/08)', () => {
  it('peça sem carimbo nenhum está fora e nunca entrou', () => {
    expect(decidirNovidade({}, AGORA, 60)).toEqual({ lancamento: false, motivo: null, entrouEm: null, ate: null });
  });

  it('publicada há 10 dias é novidade por idade, até completar a janela', () => {
    const d = decidirNovidade({ publicadoEm: diasAtras(10) }, AGORA, 60);
    expect(d.lancamento).toBe(true);
    expect(d.motivo).toBe('idade');
    expect(d.entrouEm).toBe(diasAtras(10).getTime());
    expect(d.ate).toBe(diasAtras(10).getTime() + 60 * DIA);
  });

  it('publicada há 100 dias envelheceu e saiu sozinha', () => {
    const d = decidirNovidade({ publicadoEm: diasAtras(100) }, AGORA, 60);
    expect(d.lancamento).toBe(false);
    expect(d.motivo).toBeNull();
    // Continua sabendo QUANDO entrou — é a chave da ordem, mesmo fora.
    expect(d.entrouEm).toBe(diasAtras(100).getTime());
    expect(d.ate).toBeNull();
  });

  it('a janela do env manda: 30 dias tira quem 60 deixava', () => {
    expect(decidirNovidade({ publicadoEm: diasAtras(45) }, AGORA, 60).lancamento).toBe(true);
    expect(decidirNovidade({ publicadoEm: diasAtras(45) }, AGORA, 30).lancamento).toBe(false);
  });
});

describe('decidirNovidade — a porta manual (dono, 27/11)', () => {
  it('cadastro de 2024 marcada hoje ENTRA, como se tivesse chegado hoje', () => {
    const d = decidirNovidade({ publicadoEm: '2024-03-10T12:00:00.000Z', novidadeEm: new Date(AGORA) }, AGORA, 60);
    expect(d.lancamento).toBe(true);
    expect(d.motivo).toBe('manual');
    expect(d.entrouEm).toBe(AGORA);
    expect(d.ate).toBe(AGORA + 60 * DIA);
  });

  it('a marcação na mão também envelhece — não vira a tag eterna do WooCommerce', () => {
    const d = decidirNovidade({ publicadoEm: '2024-03-10T12:00:00.000Z', novidadeEm: diasAtras(61) }, AGORA, 60);
    expect(d.lancamento).toBe(false);
    expect(d.motivo).toBeNull();
    expect(d.entrouEm).toBe(diasAtras(61).getTime());
  });

  it('no último dia da janela ainda está dentro', () => {
    expect(decidirNovidade({ novidadeEm: diasAtras(60) }, AGORA, 60).lancamento).toBe(true);
  });

  it('marcada há 30 dias e publicada há 5: a porta mais recente decide', () => {
    const d = decidirNovidade({ publicadoEm: diasAtras(5), novidadeEm: diasAtras(30) }, AGORA, 60);
    expect(d.motivo).toBe('idade');
    expect(d.entrouEm).toBe(diasAtras(5).getTime());
    expect(d.ate).toBe(diasAtras(5).getTime() + 60 * DIA);
  });

  it('marcação vencida numa peça recém-publicada não tira a peça: a idade segura', () => {
    const d = decidirNovidade({ publicadoEm: diasAtras(3), novidadeEm: diasAtras(90) }, AGORA, 60);
    expect(d.lancamento).toBe(true);
    expect(d.motivo).toBe('idade');
  });
});

describe('chaveOrdemNovidade — a ordem da vitrine', () => {
  it('marcada hoje vem na frente da publicada ontem', () => {
    const marcadaHoje = { publicadoEm: '2024-03-10T12:00:00.000Z', novidadeEm: new Date(AGORA) };
    const publicadaOntem = { publicadoEm: diasAtras(1) };
    expect(chaveOrdemNovidade(marcadaHoje)).toBeGreaterThan(chaveOrdemNovidade(publicadaOntem));
  });

  it('sem carimbo nenhum = 0, vai pro fim', () => {
    expect(chaveOrdemNovidade({})).toBe(0);
    expect(chaveOrdemNovidade({ publicadoEm: 'lixo' })).toBe(0);
  });

  it('a ordem desc pela chave bate com a decisão', () => {
    const lista = [
      { ref: 'VELHA', publicadoEm: diasAtras(400) },
      { ref: 'ONTEM', publicadoEm: diasAtras(1) },
      { ref: 'MARCADA', publicadoEm: diasAtras(400), novidadeEm: diasAtras(0) },
      { ref: 'SEMANA', publicadoEm: diasAtras(7) },
    ];
    lista.sort((a, b) => chaveOrdemNovidade(b) - chaveOrdemNovidade(a));
    expect(lista.map((p) => p.ref)).toEqual(['MARCADA', 'ONTEM', 'SEMANA', 'VELHA']);
  });
});

describe('fichaNovidade — o que a retaguarda mostra', () => {
  it('marcação viva: checkbox marcado, quem marcou e até quando', () => {
    const f = fichaNovidade(
      { publicadoEm: '2024-03-10T12:00:00.000Z', novidadeEm: diasAtras(2), novidadePor: 'thiago' },
      AGORA,
      60,
    );
    expect(f.noAr).toBe(true);
    expect(f.motivo).toBe('manual');
    expect(f.manual).toBe(true);
    expect(f.manualPor).toBe('thiago');
    expect(f.manualVencidaEm).toBeNull();
    expect(f.porIdade).toBe(false);
    expect(f.ate).toBe(new Date(diasAtras(2).getTime() + 60 * DIA).toISOString());
    expect(f.janelaDias).toBe(60);
  });

  it('marcação vencida: checkbox desmarcado, e a ficha conta quando venceu', () => {
    const f = fichaNovidade({ publicadoEm: '2024-03-10T12:00:00.000Z', novidadeEm: diasAtras(70), novidadePor: 'thiago' }, AGORA, 60);
    expect(f.noAr).toBe(false);
    expect(f.manual).toBe(false);
    expect(f.manualPor).toBe('thiago');
    expect(f.manualVencidaEm).toBe(new Date(diasAtras(70).getTime() + 60 * DIA).toISOString());
  });

  it('peça nova sem marcação: está no ar por idade, checkbox desmarcado', () => {
    const f = fichaNovidade({ publicadoEm: diasAtras(10) }, AGORA, 60);
    expect(f.noAr).toBe(true);
    expect(f.motivo).toBe('idade');
    expect(f.manual).toBe(false);
    expect(f.porIdade).toBe(true);
    expect(f.manualEm).toBeNull();
    expect(f.manualPor).toBeNull();
  });

  it('nada de nada: fora, sem datas', () => {
    const f = fichaNovidade({}, AGORA, 60);
    expect(f).toMatchObject({ noAr: false, motivo: null, manual: false, porIdade: false, ate: null, publicadoEm: null });
  });
});

/* ── NOVIDADE POR COR (dono, 12/12/2026) ─────────────────────────────────── */

describe('lerNovidadeCores / gravarNovidadeCores', () => {
  it('lê o JSON do banco com a cor normalizada', () => {
    const m = lerNovidadeCores({ ' off white ': { em: diasAtras(2).toISOString(), por: 'ana' } });
    expect([...m.keys()]).toEqual(['OFF WHITE']);
    expect(m.get('OFF WHITE')).toEqual({ em: AGORA - 2 * DIA, por: 'ana' });
  });
  it('campo torto vira vazio em vez de derrubar o catálogo', () => {
    expect(lerNovidadeCores(null).size).toBe(0);
    expect(lerNovidadeCores('{quebrado').size).toBe(0);
    expect(lerNovidadeCores(['PRETO']).size).toBe(0);
    expect(lerNovidadeCores({ PRETO: { em: 'não é data' }, '': { em: AGORA } }).size).toBe(0);
  });
  it('ida e volta; mapa vazio grava null (sem marcação)', () => {
    const m = lerNovidadeCores({ VERMELHO: { em: new Date(AGORA).toISOString(), por: null } });
    expect(lerNovidadeCores(gravarNovidadeCores(m))).toEqual(m);
    expect(gravarNovidadeCores(new Map())).toBeNull();
  });
});

describe('decidirNovidadeDaPeca — a reposição do off white e do vermelho', () => {
  const CORES = ['MARINHO', 'OFF WHITE', 'PRETO', 'VERMELHO'];
  const marcadas = {
    'OFF WHITE': { em: diasAtras(1).toISOString(), por: 'dono' },
    VERMELHO: { em: diasAtras(1).toISOString(), por: 'dono' },
  };

  it('peça velha com duas cores marcadas: entra só com as duas', () => {
    const d = decidirNovidadeDaPeca({ publicadoEm: diasAtras(300), novidadeCores: marcadas }, CORES, AGORA, 60);
    expect(d.lancamento).toBe(true);
    expect(d.motivo).toBe('manual');
    expect(d.soAlgumasCores).toBe(true);
    expect(Object.fromEntries(d.cores)).toEqual({
      MARINHO: false, 'OFF WHITE': true, PRETO: false, VERMELHO: true,
    });
    // Chegou ontem = entra pela data da marcação, e sai 60 dias depois dela.
    expect(d.entrouEm).toBe(AGORA - 1 * DIA);
    expect(d.ate).toBe(AGORA + 59 * DIA);
  });

  it('sem carimbo de cor nada muda: vale a decisão da peça', () => {
    const velha = decidirNovidadeDaPeca({ publicadoEm: diasAtras(300) }, CORES, AGORA, 60);
    expect(velha.lancamento).toBe(false);
    expect([...velha.cores.values()].every((v) => v === false)).toBe(true);
    const nova = decidirNovidadeDaPeca({ publicadoEm: diasAtras(5) }, CORES, AGORA, 60);
    expect(nova.lancamento).toBe(true);
    expect(nova.soAlgumasCores).toBe(false);
    expect([...nova.cores.values()].every((v) => v === true)).toBe(true);
  });

  it('peça inteira marcada (ou nova por idade) mantém TODAS as cores', () => {
    const d = decidirNovidadeDaPeca(
      { publicadoEm: diasAtras(300), novidadeEm: diasAtras(10), novidadeCores: marcadas }, CORES, AGORA, 60,
    );
    expect(d.soAlgumasCores).toBe(false);
    expect([...d.cores.values()].every((v) => v === true)).toBe(true);
    // O carimbo da cor é mais recente: é ele que ordena e dá a validade.
    expect(d.entrouEm).toBe(AGORA - 1 * DIA);
  });

  it('carimbo de cor vence com a mesma janela da peça', () => {
    const d = decidirNovidadeDaPeca(
      { publicadoEm: diasAtras(300), novidadeCores: { VERMELHO: { em: diasAtras(61).toISOString() } } },
      CORES, AGORA, 60,
    );
    expect(d.lancamento).toBe(false);
    expect(d.cores.get('VERMELHO')).toBe(false);
  });

  it('cor marcada que saiu da vitrine (esgotou) não segura a peça em Novidades', () => {
    const d = decidirNovidadeDaPeca(
      { publicadoEm: diasAtras(300), novidadeCores: marcadas }, ['MARINHO', 'PRETO'], AGORA, 60,
    );
    expect(d.lancamento).toBe(false);
    expect(d.novidadeCorEm).toBeNull();
  });

  it('todas as cores visíveis marcadas não é recorte', () => {
    const d = decidirNovidadeDaPeca(
      { publicadoEm: diasAtras(300), novidadeCores: marcadas }, ['OFF WHITE', 'VERMELHO'], AGORA, 60,
    );
    expect(d.lancamento).toBe(true);
    expect(d.soAlgumasCores).toBe(false);
  });

  it('a cor marcada hoje leva a peça pro topo da ordem', () => {
    const marcada = { publicadoEm: diasAtras(300), novidadeCorEm: new Date(AGORA) };
    const ontem = { publicadoEm: diasAtras(1) };
    expect(chaveOrdemNovidade(marcada)).toBeGreaterThan(chaveOrdemNovidade(ontem));
  });
});

describe('fichaNovidadeCores', () => {
  it('diz cor a cor se a marcação vale e até quando', () => {
    const f = fichaNovidadeCores(
      {
        VERMELHO: { em: diasAtras(1).toISOString(), por: 'dono' },
        PRETO: { em: diasAtras(90).toISOString(), por: 'dono' },
      },
      AGORA, 60,
    );
    expect(f.map((c) => [c.cor, c.viva])).toEqual([['PRETO', false], ['VERMELHO', true]]);
    expect(f[1].ate).toBe(new Date(AGORA + 59 * DIA).toISOString());
    expect(f[0].ate).toBeNull();
  });
});

describe('recortarCoresDaNovidade — o que a página de Novidades recebe', () => {
  const cor = (nome: string, lancamento: boolean, grade: Record<string, number>) => ({
    nome,
    lancamento,
    estoque: Object.values(grade).reduce((s, n) => s + n, 0),
    tamanhos: Object.entries(grade).map(([label, estoque]) => ({ label, estoque })),
  });
  const peca = {
    ref: '700746',
    cores: [
      cor('MARINHO', false, { '46': 3, '48': 2, '50': 4 }),
      cor('OFF WHITE', true, { '46': 2, '48': 1 }),
      cor('PRETO', false, { '46': 5, '52': 6 }),
      cor('VERMELHO', true, { '48': 2, '50': 0 }),
    ],
    tamanhos: [
      { label: '46', estoque: 10, disponivel: true },
      { label: '48', estoque: 5, disponivel: true },
      { label: '50', estoque: 4, disponivel: true },
      { label: '52', estoque: 6, disponivel: true },
    ],
    estoqueTotal: 25,
  };

  it('fica só com as cores marcadas, e grade e total acompanham', () => {
    const r = recortarCoresDaNovidade(peca) as typeof peca & { coresRecortadas?: boolean };
    expect(r.cores.map((c) => c.nome)).toEqual(['OFF WHITE', 'VERMELHO']);
    expect(r.coresRecortadas).toBe(true);
    expect(r.estoqueTotal).toBe(5);
    // O 52 só existe no preto, e o 50 do vermelho está zerado.
    expect(r.tamanhos).toEqual([
      { label: '46', estoque: 2, disponivel: true },
      { label: '48', estoque: 3, disponivel: true },
      { label: '50', estoque: 0, disponivel: false },
    ]);
  });

  it('não mexe no objeto do cache', () => {
    recortarCoresDaNovidade(peca);
    expect(peca.cores).toHaveLength(4);
    expect(peca.estoqueTotal).toBe(25);
  });

  it('peça com todas as cores dentro (ou sem cor) volta a MESMA referência', () => {
    const inteira = { ...peca, cores: peca.cores.map((c) => ({ ...c, lancamento: true })) };
    expect(recortarCoresDaNovidade(inteira)).toBe(inteira);
    const semCor = { ref: 'X', cores: [] };
    expect(recortarCoresDaNovidade(semCor)).toBe(semCor);
    // Resposta antiga, sem o campo por cor: nada é cortado.
    const antiga = { ref: 'Y', cores: [{ estoque: 3 }, { estoque: 2 }] };
    expect(recortarCoresDaNovidade(antiga)).toBe(antiga);
  });

  it('cor sem grade no payload (bloco leve da home) mantém a grade da peça', () => {
    const leve = {
      ...peca,
      cores: peca.cores.map((c) => ({ nome: c.nome, lancamento: c.lancamento, estoque: c.estoque })),
    };
    const r = recortarCoresDaNovidade(leve);
    expect(r.cores).toHaveLength(2);
    expect(r.tamanhos).toBe(peca.tamanhos);
  });
});
