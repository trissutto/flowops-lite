import { RoutingService } from './routing.service';

/**
 * A TRAVA DA CONFERÊNCIA DA MATRIZ no `confirmRoute` (dono, 29/12/2026).
 *
 * Toda criação de card passa por aqui — clique da matriz, 1-clique, separação
 * automática. O que este teste garante é a ORDEM: a recusa acontece antes de
 * qualquer escrita (nem card, nem status, nem `routingResult`), e pedido que
 * já foi roteado um dia NÃO é barrado (recalcular apaga os cards antes).
 */
function monta(order: any, opts: { nota?: boolean } = {}) {
  const escritas: string[] = [];
  const marca = (nome: string) =>
    jest.fn(async () => {
      escritas.push(nome);
      return {};
    });
  const prisma: any = {
    order: {
      findUnique: jest.fn(async () => order),
      findUniqueOrThrow: jest.fn(async () => {
        throw new Error('PASSOU_DA_TRAVA');
      }),
      update: marca('order.update'),
    },
    orderHistory: { findFirst: jest.fn(async () => (opts.nota ? { id: 'h1' } : null)), create: marca('orderHistory.create') },
    orderItemSwap: { findMany: jest.fn(async () => []) },
    pickOrder: { findMany: jest.fn(async () => []), create: marca('pickOrder.create') },
    pdvSalePayment: { findMany: jest.fn(async () => []) },
  };
  const stub = {} as any;
  const svc = new RoutingService(prisma, stub, stub, stub, stub, stub, stub, stub, stub);
  return { svc, prisma, escritas };
}

const lp = (extra: Record<string, any> = {}) => ({
  id: 'o1',
  source: 'ecommerce',
  status: 'processing',
  wcOrderNumber: 'LP-003197',
  totalAmount: 531.71,
  conferidoMatrizEm: null,
  routingResult: null,
  checkoutInfo: null,
  vendaConferidaEm: null,
  ...extra,
});

const rota: any = {
  success: true,
  strategy: 'single-store',
  assignments: [{ storeId: 's03', storeCode: '03', storeName: 'VINHEDO', items: [{ sku: 'A', quantity: 1 }] }],
  missing: [],
};

describe('confirmRoute — conferência da matriz', () => {
  const antes = { a: process.env.CONFERENCIA_MATRIZ, b: process.env.CONFERENCIA_MATRIZ_ACIMA_DE };
  beforeEach(() => {
    delete process.env.CONFERENCIA_MATRIZ;
    delete process.env.CONFERENCIA_MATRIZ_ACIMA_DE;
  });
  afterAll(() => {
    if (antes.a !== undefined) process.env.CONFERENCIA_MATRIZ = antes.a;
    if (antes.b !== undefined) process.env.CONFERENCIA_MATRIZ_ACIMA_DE = antes.b;
  });

  it('LP acima de R$ 499 sem conferência → recusa com a frase, ANTES de qualquer escrita', async () => {
    const m = monta(lp());
    await expect(m.svc.confirmRoute('o1', rota)).rejects.toThrow(/AGUARDANDO CONFERÊNCIA DA MATRIZ/);
    await expect(m.svc.confirmRoute('o1', rota)).rejects.toThrow(/LP-003197.*R\$ 531,71/);
    expect(m.escritas).toEqual([]);
    expect(m.prisma.pickOrder.findMany).not.toHaveBeenCalled();
  });

  it('ruptura também não grava `awaiting_stock` antes da conferência (senão o routingResult abriria a porta)', async () => {
    const m = monta(lp());
    await expect(m.svc.confirmRoute('o1', { success: false, strategy: 'insufficient-stock', assignments: [], missing: [] } as any)).rejects.toThrow(
      /CONFERÊNCIA DA MATRIZ/,
    );
    expect(m.escritas).toEqual([]);
  });

  const passam: Array<[string, any, { nota?: boolean }]> = [
    ['matriz carimbou a conferência', lp({ conferidoMatrizEm: new Date() }), {}],
    ['conferido pelo botão antigo (nota no histórico)', lp(), { nota: true }],
    ['🚨 pedido que JÁ foi roteado (recalcular/trocar loja apagam os cards antes)', lp({ routingResult: '{"strategy":"single-store"}' }), {}],
    ['R$ 499,00 cravado', lp({ totalAmount: 499 }), {}],
    ['venda online do PDV conferida', lp({ source: 'pdv_online', vendaConferidaEm: new Date() }), {}],
    ['live', lp({ source: 'live' }), {}],
  ];
  it.each(passam)('passa da trava: %s', async (_nome, order, opts) => {
    const m = monta(order, opts);
    // O mock estoura logo DEPOIS das travas — chegar ali é a prova de que passou.
    await expect(m.svc.confirmRoute('o1', rota)).rejects.toThrow('PASSOU_DA_TRAVA');
  });

  it('CONFERENCIA_MATRIZ=0 desliga', async () => {
    process.env.CONFERENCIA_MATRIZ = '0';
    const m = monta(lp());
    await expect(m.svc.confirmRoute('o1', rota)).rejects.toThrow('PASSOU_DA_TRAVA');
  });
});
