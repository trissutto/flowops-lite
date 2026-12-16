import { describe, expect, it } from 'vitest';
import type { PecaApi } from '@/services/products';
import { corDeAbertura, hrefDaIrma, irmasDoLookNaCor } from './look-por-cor';

type Peca = NonNullable<PecaApi['look']>['pecas'][number];
const peca = (ref: string, extra: Partial<Peca> = {}): Peca => ({
  ref, slug: `ref-${ref}`, nome: ref, preco: 100, precoPix: 95, imagem: null,
  disponivel: true, atual: false, ...extra,
});

describe('irmasDoLookNaCor', () => {
  const look = {
    id: 'a', nome: 'Saia + Cropped',
    pecas: [peca('820135', { atual: true }), peca('701069', { cor: 'MARINHO', naCor: 'MARINHO' })],
  };

  it('mostra o cropped só na saia MARINHO', () => {
    expect(irmasDoLookNaCor(look, 'MARINHO').map((p) => p.ref)).toEqual(['701069']);
    expect(irmasDoLookNaCor(look, 'BEGE')).toEqual([]);
    expect(irmasDoLookNaCor(look, null)).toEqual([]);
  });

  it('look sem cor (ou resposta antiga) vale em qualquer cor', () => {
    const geral = { id: 'g', nome: 'G', pecas: [peca('1', { atual: true }), peca('2')] };
    expect(irmasDoLookNaCor(geral, 'BEGE').map((p) => p.ref)).toEqual(['2']);
    expect(irmasDoLookNaCor(geral, null).map((p) => p.ref)).toEqual(['2']);
    expect(irmasDoLookNaCor(null, 'BEGE')).toEqual([]);
  });

  it('mesma irmã no look geral e no da cor: uma linha só, a da cor', () => {
    const dois = { id: 'd', nome: 'D', pecas: [peca('2'), peca('2', { cor: 'AZUL', naCor: 'BEGE' })] };
    expect(irmasDoLookNaCor(dois, 'BEGE').map((p) => p.cor)).toEqual(['AZUL']);
    expect(irmasDoLookNaCor(dois, 'PRETO').map((p) => p.cor)).toEqual([undefined]);
  });
});

describe('hrefDaIrma', () => {
  it('abre na cor do look', () => {
    expect(hrefDaIrma(peca('820135', { cor: 'VERDE MUSGO' }))).toBe('/produto/ref-820135?cor=VERDE%20MUSGO');
    expect(hrefDaIrma(peca('820135'))).toBe('/produto/ref-820135');
  });
});

describe('corDeAbertura', () => {
  const foto = [{ src: 'x' }];
  it('maior estoque com foto; sem foto só quando não há outra', () => {
    expect(corDeAbertura([
      { nome: 'BEGE', estoque: 3, fotos: foto },
      { nome: 'PRETO', estoque: 9, fotos: [] },
      { nome: 'MARINHO', estoque: 5, fotos: foto },
    ])).toBe('MARINHO');
    expect(corDeAbertura([{ nome: 'PRETO', estoque: 2, fotos: [] }])).toBe('PRETO');
    expect(corDeAbertura([])).toBeNull();
  });
});
