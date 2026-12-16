import type { CorApi, PecaApi } from '@/services/products';

type IrmaDoLook = NonNullable<PecaApi['look']>['pecas'][number];

/**
 * AS IRMÃS DO LOOK NA COR QUE ELA ESTÁ VENDO (dono, 16/12/2026: a saia 820135
 * e o cropped 701069 saem na mesma foto "SOMENTE NA COR MARINHO").
 *
 * O backend manda `naCor` quando o look vale só numa cor da peça da página;
 * quem sabe a cor escolhida é o navegador. Uma régua só pros três lugares que
 * mostram a irmã (coluna de compra, "Complete o look" e sacolinha) — cada um
 * com o seu filtro acabaria mostrando o cropped marinho na saia bege em um
 * deles. `naCor` ausente (look sem cor, ou resposta antiga) = vale sempre.
 */
export function irmasDoLookNaCor(
  look: PecaApi['look'] | undefined,
  cor: string | null | undefined,
): IrmaDoLook[] {
  const valem = (look?.pecas ?? []).filter((p) => !p.atual && (!p.naCor || p.naCor === cor));
  // A mesma irmã num look geral E num look desta cor: fica a da cor.
  const porRef = new Map<string, IrmaDoLook>();
  for (const p of valem) {
    const ja = porRef.get(p.ref);
    if (!ja || (!ja.naCor && p.naCor)) porRef.set(p.ref, p);
  }
  return [...porRef.values()];
}

/** Link da irmã — abre já na cor do look, quando o look tem cor. */
export function hrefDaIrma(p: Pick<IrmaDoLook, 'slug' | 'cor'>): string {
  return `/produto/${p.slug}${p.cor ? `?cor=${encodeURIComponent(p.cor)}` : ''}`;
}

/**
 * A cor em que a PDP abre quando o link não pede nenhuma: a de maior estoque
 * com foto (ver `EscolhaDaPeca`). Mora aqui porque o "Complete o look", que é
 * outro bloco da página, precisa chegar na MESMA resposta.
 */
export function corDeAbertura(
  cores: Array<Pick<CorApi, 'nome' | 'estoque' | 'fotos'>>,
): string | null {
  const comFotoEEstoque = cores
    .filter((c) => c.estoque > 0 && c.fotos.length > 0)
    .sort((a, b) => b.estoque - a.estoque);
  const comEstoque = cores.filter((c) => c.estoque > 0);
  return (comFotoEEstoque[0] ?? comEstoque[0] ?? cores[0])?.nome ?? null;
}
