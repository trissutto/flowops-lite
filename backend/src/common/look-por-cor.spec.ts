import { montarLookDaPagina, type LookCadastrado, type MembroDoLook } from './look-por-cor';

/** Catálogo de mentira: REF → cores à venda. */
const catalogo: Record<string, string[]> = {
  '820135': ['BEGE', 'MARINHO'],
  '701069': ['MARINHO'],
  '900': ['BEGE'],
  '701015': ['ESTAMPA BEGE'],
  '800317': ['ESTAMPA AZUL', 'ESTAMPA BEGE'],
};

const resolver = (m: MembroDoLook) => {
  const cores = catalogo[m.ref];
  if (!cores) return null;
  if (!m.cor) return { ref: m.ref, cor: null };
  const cor = cores.find((c) => c === m.cor!.toUpperCase());
  return cor ? { ref: m.ref, cor } : null;
};
const montar = (ref: string, looks: LookCadastrado[]) =>
  montarLookDaPagina(looks, (m) => m.ref === ref, resolver);
const irmas = (r: ReturnType<typeof montar>) =>
  (r?.pecas ?? []).filter((p) => !p.atual).map((p) => ({ ref: p.ref, cor: p.cor, naCor: p.naCor }));

const marinho: LookCadastrado = {
  id: 'a',
  nome: 'Saia + Cropped Marinho',
  pecas: [{ ref: '820135', cor: 'marinho' }, { ref: '701069', cor: 'MARINHO' }],
};

describe('look por cor', () => {
  it('saia 820135: o cropped só vale com a MARINHO escolhida', () => {
    expect(irmas(montar('820135', [marinho]))).toEqual([
      { ref: '701069', cor: 'MARINHO', naCor: 'MARINHO' },
    ]);
  });

  it('vice-versa: no cropped, a saia aparece na MARINHO', () => {
    expect(irmas(montar('701069', [marinho]))).toEqual([
      { ref: '820135', cor: 'MARINHO', naCor: 'MARINHO' },
    ]);
  });

  it('look sem cor continua valendo em qualquer cor', () => {
    const look = { id: 'k', nome: 'Kimono', pecas: [{ ref: '800317' }, { ref: '701015' }] };
    const r = montar('701015', [look]);
    expect(irmas(r)).toEqual([{ ref: '800317', cor: null, naCor: null }]);
    expect(r?.pecas.filter((p) => p.atual).map((p) => p.ref)).toEqual(['701015']);
  });

  it('um par por cor: o look novo da BEGE não apaga o da MARINHO', () => {
    const bege = { id: 'b', nome: 'Bege', pecas: [{ ref: '820135', cor: 'BEGE' }, { ref: '900' }] };
    expect(irmas(montar('820135', [bege, marinho]))).toEqual([
      { ref: '900', cor: null, naCor: 'BEGE' },
      { ref: '701069', cor: 'MARINHO', naCor: 'MARINHO' },
    ]);
  });

  it('dois looks sem cor: vale só o mais novo', () => {
    const novo = { id: 'n', nome: 'Novo', pecas: [{ ref: '820135' }, { ref: '900' }] };
    const velho = { id: 'v', nome: 'Velho', pecas: [{ ref: '820135' }, { ref: '701069' }] };
    const r = montar('820135', [novo, velho]);
    expect(r?.nome).toBe('Novo');
    expect(irmas(r).map((p) => p.ref)).toEqual(['900']);
  });

  it('a cor do look esgotou: o bloco some nos dois lados', () => {
    const look = { id: 'x', nome: 'X', pecas: [{ ref: '820135', cor: 'VERDE' }, { ref: '701069' }] };
    expect(montar('820135', [look])).toBeNull();
    expect(montar('701069', [look])).toBeNull();
  });

  it('irmã fora da vitrine não rende look', () => {
    const look = { id: 'x', nome: 'X', pecas: [{ ref: '820135' }, { ref: '999' }] };
    expect(montar('820135', [look])).toBeNull();
  });
});
