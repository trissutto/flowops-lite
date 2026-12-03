import { feedersDeJuntadaOrfa } from './destino-obrigatorio';

const sedex = { isPickup: false, pickupStoreCode: null, shippingMethod: 'SEDEX' };
const card = (id: string, code: string, status: string, ancora: string | null) => ({
  id, status, isTransfer: !!ancora, transferToStoreCode: ancora, store: { code },
});

describe('feedersDeJuntadaOrfa (ON-001392)', () => {
  it('âncora saiu do pedido: feeders sem caixa voltam a enviar direto', () => {
    const cards = [card('jun', '10', 'new', '02'), card('soro', '06', 'new', '02')];
    expect(feedersDeJuntadaOrfa(sedex, cards, new Set())).toEqual(['jun', 'soro']);
  });

  it('âncora com card ativo: nada muda', () => {
    const cards = [card('jun', '10', 'new', '02'), card('san', '02', 'separating', null)];
    expect(feedersDeJuntadaOrfa(sedex, cards, new Set())).toEqual([]);
  });

  it('feeder com caixa já criada fica (peça viajando)', () => {
    const cards = [card('jun', '10', 'separated', '02'), card('soro', '06', 'new', '02')];
    expect(feedersDeJuntadaOrfa(sedex, cards, new Set(['jun']))).toEqual(['soro']);
  });

  it('feeder já postado não é tocado', () => {
    expect(feedersDeJuntadaOrfa(sedex, [card('jun', '10', 'shipped', '02')], new Set())).toEqual([]);
  });

  it('retirada: destino obrigatório recebe sem card — feeder é o desenho certo', () => {
    const retirada = { isPickup: true, pickupStoreCode: '02', shippingMethod: 'Retirada' };
    expect(feedersDeJuntadaOrfa(retirada, [card('jun', '10', 'new', '02')], new Set())).toEqual([]);
  });
});
