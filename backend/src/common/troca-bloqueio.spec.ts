import { avisoDaTroca, bipesDaTroca, bloqueioDaTroca, cardDaPeca, motivoDeBloqueioDaTroca, orfaEhDoCardUnico } from './troca-bloqueio';

/**
 * A TRAVA DA TROCA — testes da régua que decide se ESTA peça ainda pode ser
 * trocada.
 *
 * Os dois erros doem: soltar demais manda trocar peça que está no correio (ou
 * deixa a NF-e mentindo); travar demais deixa a matriz sem saída depois de já
 * ter combinado a troca com a cliente no WhatsApp — foi o que aconteceu no
 * LP-000239 e é o caso 'pedido dividido' aqui embaixo.
 *
 * Desde 26/08 (ordem do dono) a régua trava SÓ o que já foi ENVIADO: card
 * postado, caixa de juntada na estrada ou NF-e autorizada. Separada/bipada
 * vira AVISO — o fluxo estorna o bipe e refaz o card sozinho.
 */
describe('pode trocar esta peça?', () => {
  const loja = (code: string, name: string) => ({ code, name });
  const card = (id: string, status: string, storeId: string, code: string, name: string) => ({
    id,
    status,
    storeId,
    store: loja(code, name),
  });

  const aberto = {
    orderStatus: 'separating',
    card: card('card-1', 'new', 'store-1', '01', 'ITANHAÉM'),
    bipesDaPeca: 0,
  };

  test('pedido em separação, card da peça ainda "new": pode trocar', () => {
    expect(motivoDeBloqueioDaTroca(aberto)).toBeNull();
  });

  test('peça que nenhuma loja pegou (sem card): pode trocar', () => {
    expect(motivoDeBloqueioDaTroca({ orderStatus: 'awaiting_stock', card: null, bipesDaPeca: 0 })).toBeNull();
  });

  test.each(['delivered', 'cancelled'])('pedido %s: não troca mais', (orderStatus) => {
    expect(motivoDeBloqueioDaTroca({ ...aberto, orderStatus })).toMatch(/portal de trocas|devolução/);
  });

  /**
   * Pedido `shipped` NÃO fecha mais a régua sozinho (26/08): dividido, ele
   * vira shipped com a caixa de UMA loja na rua — a peça que ficou pra trás
   * continua trocável enquanto o card DELA não postar.
   */
  test('pedido shipped com card da peça ainda "new": pode trocar', () => {
    expect(motivoDeBloqueioDaTroca({ ...aberto, orderStatus: 'shipped' })).toBeNull();
  });

  test('card DELA separado: LIBERADO (vira aviso, não trava) — ordem 26/08', () => {
    const ctx = {
      ...aberto,
      card: card('card-1', 'separated', 'store-1', '01', 'ITANHAÉM'),
    };
    expect(motivoDeBloqueioDaTroca(ctx)).toBeNull();
    expect(avisoDaTroca(ctx)).toContain('ITANHAÉM');
  });

  test('card DELA já postado: trava falando em postagem', () => {
    const motivo = motivoDeBloqueioDaTroca({
      ...aberto,
      card: card('card-1', 'shipped', 'store-1', '01', 'ITANHAÉM'),
    });
    expect(motivo).toMatch(/postou/);
  });

  test('bipe DELA não trava mais — vira aviso de estorno', () => {
    expect(motivoDeBloqueioDaTroca({ ...aberto, bipesDaPeca: 1 })).toBeNull();
    expect(avisoDaTroca({ ...aberto, bipesDaPeca: 1 })).toMatch(/estorna o bipe/);
  });

  test('caixa de juntada na estrada trava (peça lacrada indo pra âncora)', () => {
    const motivo = motivoDeBloqueioDaTroca({
      ...aberto,
      card: card('card-1', 'separated', 'store-1', '01', 'ITANHAÉM'),
      caixaDaJuntada: { status: 'in_transit' },
    });
    expect(motivo).toMatch(/caixa da juntada/);
  });

  test('caixa de juntada ainda ABERTA não trava', () => {
    expect(
      motivoDeBloqueioDaTroca({
        ...aberto,
        card: card('card-1', 'separated', 'store-1', '01', 'ITANHAÉM'),
        caixaDaJuntada: { status: 'open' },
      }),
    ).toBeNull();
  });

  test('bipe de envio órfão trava (card postado/apagado sem estorno — ON-000106)', () => {
    expect(
      motivoDeBloqueioDaTroca({ orderStatus: 'shipped', card: null, bipesDaPeca: 0, bipesEnviados: 1 }),
    ).toMatch(/já saiu/);
  });

  test('NF-e do card DELA trava, com o número na mensagem', () => {
    expect(
      motivoDeBloqueioDaTroca({ ...aberto, notaAutorizada: { numero: 689 } }),
    ).toContain('689');
  });

  test('sem nada separado/bipado: nenhum aviso', () => {
    expect(avisoDaTroca(aberto)).toBeNull();
  });

  /**
   * O CASO QUE ORIGINOU A REGRA (LP-000239, 26/08): SOROCABA bipou, emitiu a
   * NF-e 689 e postou as DUAS peças dela; a terceira (BMM-008 PRETO 50) não
   * existia em loja nenhuma e continuava no card "new" de ITANHAÉM. A cliente
   * combinou trocar por LARANJA e o sistema recusou por causa da SOROCABA.
   */
  test('pedido dividido: irmã já postou a peça DELA — esta aqui continua trocável', () => {
    const cards = [
      card('card-sorocaba', 'shipped', 'store-06', '06', 'SOROCABA'),
      card('card-itanhaem', 'new', 'store-01', '01', 'ITANHAÉM'),
    ];
    const peca = { assignedStoreId: 'store-01' };
    const dela = cardDaPeca(cards, peca);
    expect(dela?.id).toBe('card-itanhaem');
    expect(
      motivoDeBloqueioDaTroca({ orderStatus: 'separating', card: dela, bipesDaPeca: 0 }),
    ).toBeNull();
  });

  /**
   * DUAS PEÇAS IGUAIS (21/09): mesmo SKU, lojas diferentes. O bipe congela o
   * SKU, não a linha — o bipe da irmã que já foi postada travava a troca da
   * que ficou pra trás ("esta peça já saiu").
   */
  describe('bipes de peças iguais (mesmo SKU)', () => {
    const status = new Map([
      ['card-sorocaba', 'shipped'],
      ['card-itanhaem', 'new'],
    ]);

    test('irmã IGUAL postada por outra loja: não trava a que ficou na arara', () => {
      const r = bipesDaTroca([{ pickOrderId: 'card-sorocaba' }], status, { id: 'card-itanhaem' });
      expect(r).toEqual({ bipesDaPeca: 0, bipesEnviados: 0 });
      expect(
        motivoDeBloqueioDaTroca({
          orderStatus: 'shipped',
          card: card('card-itanhaem', 'new', 'store-01', '01', 'ITANHAÉM'),
          ...r,
        }),
      ).toBeNull();
    });

    test('irmã postada e ESTA sem loja nenhuma (ruptura): troca liberada', () => {
      expect(bipesDaTroca([{ pickOrderId: 'card-sorocaba' }], status, null)).toEqual({
        bipesDaPeca: 0,
        bipesEnviados: 0,
      });
    });

    test('bipe no card DELA ainda aberto: só aviso', () => {
      expect(bipesDaTroca([{ pickOrderId: 'card-itanhaem' }], status, { id: 'card-itanhaem' })).toEqual({
        bipesDaPeca: 1,
        bipesEnviados: 0,
      });
    });

    test('bipe no card DELA já postado: conta como enviado', () => {
      expect(bipesDaTroca([{ pickOrderId: 'card-sorocaba' }], status, { id: 'card-sorocaba' })).toEqual({
        bipesDaPeca: 0,
        bipesEnviados: 1,
      });
    });

    test('bipe de card APAGADO (órfão — ON-000106) continua travando, com ou sem card', () => {
      expect(bipesDaTroca([{ pickOrderId: 'apagado' }], status, { id: 'card-itanhaem' }).bipesEnviados).toBe(1);
      expect(bipesDaTroca([{ pickOrderId: 'apagado' }], status, null).bipesEnviados).toBe(1);
    });
  });

  describe('de quem é a peça', () => {
    const cards = [
      card('card-a', 'new', 'store-a', '01', 'ITANHAÉM'),
      card('card-b', 'shipped', 'store-b', '06', 'SOROCABA'),
    ];

    test('segue o assignedStoreId', () => {
      expect(cardDaPeca(cards, { assignedStoreId: 'store-b' })?.id).toBe('card-b');
    });

    test('peça sem loja num pedido de VÁRIOS cards: de ninguém (não trava)', () => {
      expect(cardDaPeca(cards, { assignedStoreId: null })).toBeNull();
    });

    test('peça sem loja num pedido de UM card só: é dele (mesmo critério do card da loja)', () => {
      expect(cardDaPeca([cards[0]], { assignedStoreId: null })?.id).toBe('card-a');
    });

    test('loja atribuída sem card correspondente: de ninguém', () => {
      expect(cardDaPeca(cards, { assignedStoreId: 'store-z' })).toBeNull();
    });

    test('pedido de loja única (nenhuma peça com loja): a sem loja é do card único', () => {
      const pecas = [{ assignedStoreId: null }, { assignedStoreId: null }];
      expect(cardDaPeca([cards[0]], { assignedStoreId: null }, pecas)?.id).toBe('card-a');
    });

    test('ON-001517: outra peça TEM loja → a sem loja é órfã, não do card que sobrou', () => {
      // vestido em Limeira (card único), blusas sem loja
      const pecas = [{ assignedStoreId: 'store-a' }, { assignedStoreId: null }, { assignedStoreId: null }];
      expect(cardDaPeca([cards[0]], { assignedStoreId: null }, pecas)).toBeNull();
      expect(orfaEhDoCardUnico(pecas)).toBe(false);
    });

    test('a peça com loja continua achando o card dela', () => {
      const pecas = [{ assignedStoreId: 'store-a' }, { assignedStoreId: null }];
      expect(cardDaPeca([cards[0]], { assignedStoreId: 'store-a' }, pecas)?.id).toBe('card-a');
    });
  });
});

/**
 * A CHAVE DA MATRIZ (10/09/2026, LP-001312). A trava continua igual — o que
 * a régua passou a devolver junto é o PREÇO de abrir ela. Sem isso a matriz
 * clicaria "forçar" sem saber que o estoque de uma loja vai voltar sozinho.
 */
describe('bloqueioDaTroca — toda trava diz também o que custa destravar', () => {
  const card = (status: string) => ({
    id: 'card-1',
    status,
    storeId: 'store-1',
    store: { code: '06', name: 'SOROCABA' },
  });

  test('peça postada: a consequência fala do estorno de estoque da loja', () => {
    const b = bloqueioDaTroca({ orderStatus: 'separating', card: card('shipped'), bipesDaPeca: 0 });
    expect(b?.motivo).toMatch(/postou/);
    expect(b?.consequencia).toMatch(/estoque/i);
    expect(b?.consequencia).toContain('SOROCABA');
  });

  test('NF-e autorizada: a consequência lembra que a nota continua com a peça velha', () => {
    const b = bloqueioDaTroca({
      orderStatus: 'separating',
      card: card('separating'),
      bipesDaPeca: 0,
      notaAutorizada: { numero: 689 },
    });
    expect(b?.consequencia).toContain('689');
    expect(b?.consequencia).toMatch(/nota/i);
  });

  test('caixa lacrada: a consequência conta que a peça velha chega na âncora sem pedido', () => {
    const b = bloqueioDaTroca({
      orderStatus: 'separating',
      card: card('separated'),
      bipesDaPeca: 0,
      caixaDaJuntada: { status: 'in_transit' },
    });
    expect(b?.consequencia).toMatch(/âncora/);
  });

  test('sem trava, não há o que destravar', () => {
    expect(bloqueioDaTroca({ orderStatus: 'separating', card: card('new'), bipesDaPeca: 0 })).toBeNull();
  });

  test('o texto antigo continua sendo o motivo — nenhuma tela quebrou', () => {
    const ctx = { orderStatus: 'separating', card: card('shipped'), bipesDaPeca: 0 };
    expect(motivoDeBloqueioDaTroca(ctx)).toBe(bloqueioDaTroca(ctx)!.motivo);
  });

  /**
   * LP-001312 (11/09): card postado COM NF-e 113 autorizada. O "Cancelar nota"
   * da ficha só aparece em card não postado, e o destrave apaga o card — quem
   * não lê a ordem certa aqui fica com a nota da peça velha valendo.
   */
  test('card postado com NF-e: manda cancelar a nota ANTES, e diz como', () => {
    const b = bloqueioDaTroca({
      orderStatus: 'shipped',
      card: card('shipped'),
      bipesDaPeca: 0,
      notaAutorizada: { numero: 113 },
    });
    expect(b?.consequencia).toContain('113');
    expect(b?.consequencia).toMatch(/ANTES/);
    expect(b?.consequencia).toContain('Cancelar nota');
  });

  test('card postado sem nota: a consequência não inventa nota', () => {
    const b = bloqueioDaTroca({ orderStatus: 'shipped', card: card('shipped'), bipesDaPeca: 0 });
    expect(b?.consequencia).not.toMatch(/NF-e/);
  });

  test('card ENTREGUE: a peça está com a cliente e NÃO volta pro estoque na troca', () => {
    const b = bloqueioDaTroca({ orderStatus: 'separating', card: card('delivered'), bipesDaPeca: 0 });
    expect(b?.consequencia).toMatch(/COM A CLIENTE/);
    expect(b?.consequencia).toMatch(/NÃO volta pro estoque/);
  });
});
