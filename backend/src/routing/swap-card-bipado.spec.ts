import { RoutingService } from './routing.service';

/**
 * "↔ TROCAR LOJA" EM CARD QUE A LOJA JÁ BIPOU E NÃO POSTOU (21/12/2026 —
 * LP-003160).
 *
 * Sorocaba bipou as 3 peças do pedido (card `separated`) e a matriz precisava
 * de uma delas de volta na arara: a loja não reporta mais depois do bipe, o
 * "mover peça" recusa e manda usar o ↔ Trocar loja — que a tela mantinha
 * apagado. A tela abriu; este teste segura o que ela passou a depender:
 * a peça VOLTA pro estoque da loja antiga ANTES de o card sumir, e a resposta
 * diz quantas voltaram.
 */
describe('RoutingService.swapSinglePickOrder — card bipado e não postado', () => {
  const montar = (status: string) => {
    const ordem: string[] = [];
    const tx: any = {
      pickOrder: { delete: jest.fn(async () => { ordem.push('apaga-card'); return {}; }) },
      orderItem: { updateMany: jest.fn(async () => { ordem.push('desatribui'); return { count: 3 }; }) },
      orderHistory: { create: jest.fn(async () => ({})) },
    };
    const prisma: any = {
      pickOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'card-15', status, store: { id: 'store-15', code: '15', name: 'SOROCABA' }, order: { id: 'order-1' },
        }),
        findMany: jest
          .fn()
          // 1ª leitura: os OUTROS cards do pedido (nenhum)
          .mockResolvedValueOnce([])
          // 2ª leitura: o card novo, depois do confirmRoute
          .mockResolvedValue([{ id: 'card-03', status: 'new', store: { code: '03', name: 'VINHEDO' } }]),
      },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'i1', sku: '8000000048325', quantity: 1 },
          { id: 'i2', sku: '8000000046031', quantity: 1 },
          { id: 'i3', sku: '8000000040909', quantity: 1 },
        ]),
      },
      store: {
        findMany: jest.fn().mockResolvedValue([{ id: 'store-15', code: '15' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'store-03', code: '03', name: 'VINHEDO' }),
      },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const gateway: any = { emitPickOrderRemoved: jest.fn() };
    const erp: any = { increaseStockAsync: jest.fn() };
    const pickScans: any = {
      revertPickOrderStock: jest.fn(async () => {
        ordem.push('estorna');
        return { pecas: 3, escopo: 'card-inteiro' };
      }),
    };
    const service = new RoutingService(
      prisma,
      {} as any,
      erp,
      gateway,
      {} as any,
      {} as any,
      {} as any,
      pickScans,
      { mapaParaRoteamento: async () => new Map() } as any,
    );
    // Descobre onde o ErpService entrou, seja qual for a ordem do construtor.
    (service as any).erp = erp;
    const confirmRoute = jest
      .spyOn(service, 'confirmRoute')
      .mockImplementation(async () => { ordem.push('cria-card-novo'); return { persisted: true } as any; });
    return { service, prisma, tx, erp, pickScans, confirmRoute, ordem };
  };

  it.each(['separated', 'ready'])(
    'card "%s": devolve a peça à loja antiga ANTES de apagar o card, e conta quantas voltaram',
    async (status) => {
      const { service, erp, pickScans, confirmRoute, ordem } = montar(status);

      const res: any = await service.swapSinglePickOrder('card-15', { forceStoreCode: '03' });

      // O estorno é o do BIPE (não o de card postado, que devolve por fora).
      expect(erp.increaseStockAsync).not.toHaveBeenCalled();
      expect(pickScans.revertPickOrderStock).toHaveBeenCalledTimes(1);
      expect(pickScans.revertPickOrderStock).toHaveBeenCalledWith('card-15', {
        reason: 'store_swap',
        jaEstornadoPeloCaller: false,
      });
      // Ordem que importa: com o card apagado ou as peças desatribuídas, o
      // estorno não teria mais de onde ler o que devolver.
      expect(ordem).toEqual(['estorna', 'apaga-card', 'desatribui', 'cria-card-novo']);

      expect(confirmRoute).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({
          assignments: [
            expect.objectContaining({
              storeId: 'store-03',
              items: [
                { sku: '8000000048325', quantity: 1 },
                { sku: '8000000046031', quantity: 1 },
                { sku: '8000000040909', quantity: 1 },
              ],
            }),
          ],
        }),
        undefined,
      );
      expect(res.ok).toBe(true);
      expect(res.oldStoreCode).toBe('15');
      expect(res.estorno).toEqual({ pecas: 3, escopo: 'card-inteiro' });
    },
  );

  it('estorno que falha NÃO apaga o card — a peça não some sem dono', async () => {
    const { service, tx, pickScans, confirmRoute } = montar('separated');
    pickScans.revertPickOrderStock.mockRejectedValueOnce(new Error('estoque indisponível'));

    await expect(service.swapSinglePickOrder('card-15', { forceStoreCode: '03' })).rejects.toThrow(
      'estoque indisponível',
    );
    expect(tx.pickOrder.delete).not.toHaveBeenCalled();
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(confirmRoute).not.toHaveBeenCalled();
  });
});
