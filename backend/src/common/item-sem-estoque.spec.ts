import { cardsQueTravamATrocaDeEntrega, ehItemSemEstoque, ehPecaRoteavel } from './item-sem-estoque';

describe('ehItemSemEstoque', () => {
  test('FRETE nunca é peça (o bug do ON-000001)', () => {
    expect(ehItemSemEstoque({ sku: 'FRETE', ref: 'FRETE' })).toBe(true);
    expect(ehItemSemEstoque({ sku: 'frete' })).toBe(true);
  });

  test('linha MANUAL (vale presente, ajuste) não tem estoque', () => {
    expect(ehItemSemEstoque({ sku: 'MANUAL-1786712555032', ref: 'MANUAL' })).toBe(true);
  });

  test('peça de verdade continua sendo roteada', () => {
    expect(ehItemSemEstoque({ sku: '5355280', ref: '17485', cor: 'VERMELHO' } as any)).toBe(false);
  });

  test('produto real com desconto manual NÃO é excluído (regra de 16/07)', () => {
    // promoTag='MANUAL' com sku/ref de catálogo é peça — excluir isso deixava
    // estoque fantasma no Wincred.
    expect(ehItemSemEstoque({ sku: '700961', ref: '700961', promoTag: 'MANUAL' })).toBe(false);
  });

  test('item sem SKU não tem como ser localizado', () => {
    expect(ehItemSemEstoque({ sku: '' })).toBe(true);
  });
});

describe('ehPecaRoteavel (21/12 — LP-003142)', () => {
  test('peça viva vai pro roteamento', () => {
    expect(ehPecaRoteavel({ sku: '3989302', ref: 'BMM-008', cancelledAt: null })).toBe(true);
    expect(ehPecaRoteavel({ sku: '3989302', ref: 'BMM-008' })).toBe(true);
  });

  test('peça cancelada na ficha não vai — nem como Date, nem como texto do JSON', () => {
    expect(ehPecaRoteavel({ sku: '11258155', ref: 'VB2750', cancelledAt: new Date() })).toBe(false);
    expect(ehPecaRoteavel({ sku: '11258155', ref: 'VB2750', cancelledAt: '2026-12-21T21:00:00.000Z' })).toBe(false);
  });

  test('frete e manual continuam fora', () => {
    expect(ehPecaRoteavel({ sku: 'FRETE', ref: 'FRETE' })).toBe(false);
    expect(ehPecaRoteavel({ sku: 'MANUAL-1', ref: 'MANUAL' })).toBe(false);
  });
});

describe('cardsQueTravamATrocaDeEntrega (21/12 — LP-003142)', () => {
  test('card cancelado não trava: pedido cancelado e reaberto vira retirada', () => {
    expect(cardsQueTravamATrocaDeEntrega([{ status: 'cancelled' }])).toEqual([]);
  });

  test('card na fila ou separando não trava (o recalcular refaz)', () => {
    expect(cardsQueTravamATrocaDeEntrega([{ status: 'new' }, { status: 'separating' }])).toEqual([]);
  });

  test('card que a loja finalizou ou postou continua travando', () => {
    const cards = [{ status: 'separated' }, { status: 'ready' }, { status: 'shipped' }, { status: 'delivered' }, { status: 'cancelled' }];
    expect(cardsQueTravamATrocaDeEntrega(cards).map((c) => c.status)).toEqual(['separated', 'ready', 'shipped', 'delivered']);
  });
});
