import { describe, expect, it } from 'vitest';
import { explodirPorCor, type CorApi, type PecaApi } from './products';

/**
 * NOVIDADE POR COR (dono, 12/12/2026): "chegou reposição no off white e
 * vermelho, mas se eu selecionar pra novidades vão todas as cores". A
 * retaguarda marca cor a cor; o backend manda `lancamento` em cada cor e, na
 * listagem de novidades, a peça já recortada (`coresRecortadas`).
 */
const cor = (nome: string, estoque: number, lancamento?: boolean): CorApi => ({
  nome,
  estoque,
  preco: 89.9,
  lancamento,
  swatch: { tipo: 'cor', hex: null, focoX: null, focoY: null, imagem: null },
  fotos: [{ src: `https://fotos.test/${nome}.jpg` }],
  titulo: null,
  youtubeUrl: null,
  tamanhos: [{ label: '48', sku: `sku-${nome}`, estoque, disponivel: estoque > 0, preco: 89.9 }],
});

const peca = (cores: CorApi[], extra: Partial<PecaApi> = {}): PecaApi => ({
  ref: '700746', slug: 'blusa-700746', nome: 'Blusa Manga Curta',
  descricaoCurta: null, descricaoCompleta: null, marca: 'JOIN', categoria: 'blusas',
  preco: 89.9, precoPix: 85.41, parcelamento: { vezes: 12, valor: 7.49 },
  cores,
  tamanhos: [{ label: '48', estoque: 20, disponivel: true }],
  estoqueTotal: 20, disponivel: true,
  imagens: [{ src: 'https://fotos.test/PRETO.jpg' }],
  modelagem: null, composicao: null,
  destaque: false, lancamento: true, promocao: false,
  ...extra,
});

describe('explodirPorCor — novidade por cor', () => {
  it('fora da página de novidades: as 4 cores viram card, e só as que chegaram levam "novo"', () => {
    const cards = explodirPorCor(
      peca([cor('MARINHO', 6, false), cor('OFF WHITE', 5, true), cor('PRETO', 9, false), cor('VERMELHO', 4, true)]),
    );
    expect(cards).toHaveLength(4);
    const comNovo = cards.filter((c) => c.badges?.includes('novo')).map((c) => c.vitrineCor?.nome);
    expect(comNovo.sort()).toEqual(['OFF WHITE', 'VERMELHO']);
  });

  it('na página de novidades a peça chega recortada: só os cards das cores marcadas', () => {
    const cards = explodirPorCor(
      peca([cor('OFF WHITE', 5, true), cor('VERMELHO', 4, true)], { coresRecortadas: true }),
    );
    expect(cards.map((c) => c.vitrineCor?.nome).sort()).toEqual(['OFF WHITE', 'VERMELHO']);
  });

  it('recortada com UMA cor: o card é o da cor, não o da peça inteira', () => {
    const [card, ...resto] = explodirPorCor(peca([cor('VERMELHO', 4, true)], { coresRecortadas: true }));
    expect(resto).toHaveLength(0);
    expect(card.vitrineCor?.nome).toBe('VERMELHO');
    // A capa é a foto do vermelho — a da peça (preto) anunciaria a cor que não chegou.
    expect(card.images[0].src).toContain('VERMELHO');
    expect(card.badges).toContain('novo');
  });

  it('recortada cuja cor marcada não tem foto não vira card', () => {
    const semFoto = { ...cor('VERMELHO', 4, true), fotos: [] };
    expect(explodirPorCor(peca([semFoto], { coresRecortadas: true }))).toEqual([]);
  });

  it('resposta antiga (sem o campo por cor) segue como sempre', () => {
    const cards = explodirPorCor(peca([cor('PRETO', 9), cor('VERMELHO', 4)]));
    expect(cards).toHaveLength(2);
    expect(cards.every((c) => c.badges?.includes('novo'))).toBe(true);
    // Cor única continua sendo o card da peça.
    const unico = explodirPorCor(peca([cor('PRETO', 9)]));
    expect(unico).toHaveLength(1);
    expect(unico[0].vitrineCor).toBeUndefined();
  });
});
