/**
 * LOOK POR COR — "Sai na mesma foto" que vale só numa cor (dono, 16/12/2026).
 *
 * O look nasceu (13/08) valendo pra REF inteira. A Saia 820135 tem BEGE e
 * MARINHO, e só a MARINHO foi fotografada com o Cropped 701069: sem a cor no
 * look, o cropped marinho aparecia também pra quem estava vendo a saia bege.
 *
 * Cada peça do look pode ter uma `cor`. Vazia = o comportamento de sempre
 * (vale em qualquer cor). Preenchida, ela vale nos DOIS sentidos:
 *   - na página DESTA peça, as irmãs só aparecem com esta cor escolhida
 *     (`naCor` em cada irmã — quem sabe a cor escolhida é o navegador);
 *   - na página da IRMÃ, esta peça aparece com a foto, o preço e o link
 *     desta cor.
 *
 * Função pura: quem resolve REF → card é o catálogo da vitrine, de fora.
 */

export interface MembroDoLook {
  ref: string;
  cor?: string | null;
}

export interface LookCadastrado {
  id: string;
  nome: string;
  pecas: MembroDoLook[];
}

/** O mínimo que a régua precisa do card; o resto passa reto. */
export interface CartaoDoLook {
  ref: string;
  /** A cor do look, com o nome do catálogo. null = qualquer cor. */
  cor: string | null;
}

export type PecaDoLook<C extends CartaoDoLook> = C & {
  atual: boolean;
  /** Só aparece com ESTA cor escolhida na página. null = sempre. */
  naCor: string | null;
};

/**
 * Junta os looks de UMA peça no que a página dela mostra.
 *
 * `looks` vem do mais novo pro mais antigo. Dos looks em que a peça entra SEM
 * cor vale só o mais novo (regra de sempre). Dos looks em que ela entra COM
 * cor valem todos: a saia pode ter um par na MARINHO e outro na BEGE, e
 * cadastrar o segundo não pode apagar o primeiro calado.
 */
export function montarLookDaPagina<C extends CartaoDoLook>(
  looks: LookCadastrado[],
  ehDaPagina: (membro: MembroDoLook, cartao: C | null) => boolean,
  resolver: (membro: MembroDoLook) => C | null,
): { id: string; nome: string; pecas: PecaDoLook<C>[] } | null {
  let principal: { id: string; nome: string } | null = null;
  let atual: PecaDoLook<C> | null = null;
  let jaTemSemCor = false;
  const irmas = new Map<string, PecaDoLook<C>>();

  for (const look of looks) {
    const membros = look.pecas.map((m) => {
      const cartao = resolver(m);
      return { m, cartao, daPagina: ehDaPagina(m, cartao) };
    });
    // Peça fora da vitrine (ou cor fora) não aparece; sobrou uma só, não é look.
    if (new Set(membros.filter((x) => x.cartao).map((x) => x.cartao!.ref)).size < 2) continue;

    const proprios = membros.filter((x) => x.daPagina);
    if (!proprios.length) continue;
    const semCor = proprios.some((x) => !x.m.cor);
    if (semCor && jaTemSemCor) continue;
    // `cor` do card tem o nome do CATÁLOGO, o mesmo que o navegador compara.
    const cores: Array<string | null> = semCor
      ? [null]
      : [...new Set(proprios.map((x) => x.cartao?.cor).filter((c): c is string => !!c))];
    if (!cores.length) continue; // a cor desta peça não está à venda agora
    if (semCor) jaTemSemCor = true;

    principal ??= { id: look.id, nome: look.nome };
    const meu = proprios.find((x) => x.cartao)?.cartao;
    if (!atual && meu) atual = { ...meu, atual: true, naCor: null };

    for (const naCor of cores) {
      for (const x of membros) {
        if (x.daPagina || !x.cartao) continue;
        const chave = `${x.cartao.ref}|${x.cartao.cor ?? ''}|${naCor ?? ''}`;
        if (!irmas.has(chave)) irmas.set(chave, { ...x.cartao, atual: false, naCor });
      }
    }
  }

  if (!principal || !irmas.size) return null;
  return { ...principal, pecas: [...(atual ? [atual] : []), ...irmas.values()] };
}
