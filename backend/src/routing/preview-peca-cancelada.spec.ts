import { RoutingService } from './routing.service';

/**
 * PEÇA CANCELADA NA FICHA NÃO ENTRA NO ROTEAMENTO (21/12/2026 — LP-003142).
 *
 * A cliente desistiu de UMA peça (VB2750) e quis retirar as outras duas em
 * Anália Franco. A peça é cancelada na ficha (`cancelledAt`) e a entrega vira
 * retirada — o que re-roteia o pedido inteiro. O `previewRoute` lia
 * `order.items` cru: a engine recebia também a peça cancelada, podia abrir
 * card numa loja só pra ela e, sem estoque na rede, devolvia RUPTURA pro
 * pedido — segurando as duas peças que a cliente ainda quer.
 */
describe('RoutingService.previewRoute — peça cancelada fica fora da engine', () => {
  const montar = (items: any[]) => {
    const prisma: any = {
      order: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'order-1',
          wcOrderNumber: 'LP-003142',
          pickupStoreCode: '19',
          isPickup: true,
          shippingCep: '01425010',
          shippingMethod: 'RETIRADA NA LOJA — ANALIA FRANCO',
          items,
          pickOrders: [],
        }),
      },
      store: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'store-19', code: '19', name: 'ANALIA FRANCO', cep: '03337000', priorityScore: 0, active: true },
        ]),
      },
    };
    const stock: any = { getStockFor: jest.fn().mockResolvedValue(new Map()) };
    const engine: any = {
      route: jest.fn().mockReturnValue({ success: true, strategy: 'pickup-lock', assignments: [], missing: [] }),
    };
    const extraviadas: any = { mapaParaRoteamento: jest.fn().mockResolvedValue(new Map()) };
    const service = new RoutingService(
      prisma, stock, engine, {} as any, {} as any, {} as any, {} as any, {} as any, extraviadas,
    );
    // Qualquer que seja a ordem do construtor, cada colaborador no seu lugar.
    Object.assign(service as any, { prisma, stock, engine, extraviadas });
    jest.spyOn(service as any, 'getCommittedStock').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'subtractCommitted').mockImplementation((s: any) => s);
    jest.spyOn(service as any, 'subtractExtraviadas').mockImplementation((s: any) => s);
    jest.spyOn(service as any, 'grupoJuntada').mockResolvedValue([]);
    return { service, engine, stock };
  };

  it('a engine recebe só as peças vivas — a cancelada não vira card nem ruptura', async () => {
    const { service, engine, stock } = montar([
      { sku: '3989302', ref: 'BMM-008', quantity: 1, cancelledAt: null },
      { sku: '5360598', ref: '12980', quantity: 1, cancelledAt: null },
      { sku: '11258155', ref: 'VB2750', quantity: 1, cancelledAt: new Date('2026-12-21T21:00:00Z') },
    ]);

    await service.previewRoute('order-1');

    expect(engine.route).toHaveBeenCalledTimes(1);
    expect(engine.route.mock.calls[0][0].items).toEqual([
      { sku: '3989302', quantity: 1 },
      { sku: '5360598', quantity: 1 },
    ]);
    // O estoque também só é consultado pro que vai ser separado.
    expect(stock.getStockFor.mock.calls[0][0]).toEqual(['3989302', '5360598']);
  });

  it('pedido sem peça cancelada roteia tudo, como sempre (frete continua fora)', async () => {
    const { service, engine } = montar([
      { sku: '3989302', ref: 'BMM-008', quantity: 1, cancelledAt: null },
      { sku: 'FRETE', ref: 'FRETE', quantity: 1, cancelledAt: null },
    ]);

    await service.previewRoute('order-1');

    expect(engine.route.mock.calls[0][0].items).toEqual([{ sku: '3989302', quantity: 1 }]);
  });

  it('o swap de uma loja (onlyItems) segue roteando exatamente o que o chamador mandou', async () => {
    const { service, engine } = montar([
      { sku: '11258155', ref: 'VB2750', quantity: 1, cancelledAt: new Date() },
    ]);

    await service.previewRoute('order-1', { onlyItems: [{ sku: '5360598', quantity: 1 }] });

    expect(engine.route.mock.calls[0][0].items).toEqual([{ sku: '5360598', quantity: 1 }]);
  });
});
