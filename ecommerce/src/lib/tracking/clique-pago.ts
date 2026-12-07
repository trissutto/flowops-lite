/**
 * ISTO FOI ANÚNCIO? — a regra que carimba `pago` em cada evento do site.
 *
 * Mora num módulo puro (sem `server-only`, sem rede) pra poder ter teste: é a
 * regra que decide em qual coluna do relatório a visita cai, e um erro aqui
 * não quebra nada — só mente.
 *
 * ── O QUE MUDOU EM 07/12/2026 ──
 *
 * Até aqui, `fbclid` SOZINHO marcava a visita como paga. A ideia era boa pro
 * `gclid` (o Google só o escreve em clique de anúncio) e foi estendida ao
 * `fbclid` sem conferir: o Facebook e o Instagram penduram `fbclid` em TODO
 * link de saída — post orgânico, link da bio, mensagem, compartilhamento.
 *
 * Medido em 01–06/12: 645 sessões apareciam como "Meta pago, sem campanha".
 * 436 delas tinham `canal=facebook, midia=referral` (a origem foi deduzida do
 * referrer, não de UTM), 325 entraram pela HOME e 3 compraram. Não é anúncio:
 * anúncio nosso sai com UTM e cai em peça ou categoria. Essas visitas
 * afundavam a conversão do tráfego pago do Meta com gente que ninguém pagou
 * pra trazer.
 *
 * A regra agora: `fbclid` só vale como anúncio quando vem ACOMPANHADO de
 * marca de campanha (`utm_campaign` ou `utm_id`). O anúncio mal etiquetado —
 * com campanha e sem `utm_medium` — continua contando como pago; é o caso que
 * a regra antiga protegia e segue protegido.
 *
 * ⚠️ O custo desta escolha: anúncio do Meta SEM UTM NENHUMA passa a aparecer
 * como orgânico. Hoje todos os anúncios da conta levam o modelo de UTM; se
 * um dia subir um sem, ele some da coluna "pago" — e a pista é uma campanha
 * com gasto no Gerenciador e zero sessão na cascata.
 *
 * ⚠️ TEM GÊMEA NO BACKEND: `SQL_PAGO` em `site-metrics.service.ts` aplica a
 * MESMA regra na leitura, pras linhas gravadas antes desta data (que estão no
 * banco com `pago=true`). Mudou aqui, muda lá.
 */

export interface OrigemParaClassificar {
  source?: string | null;
  medium?: string | null;
  campaign?: string | null;
  id?: string | null;
  gclid?: string | null;
  gbraid?: string | null;
  wbraid?: string | null;
  fbclid?: string | null;
}

export interface CliqueClassificado {
  /** `true` só com prova de anúncio. */
  pago: boolean;
  /** De qual plataforma veio o clique, quando dá pra saber — pago ou não. */
  plataforma: string | null;
}

/** `utm_medium` que diz, por escrito, que foi anúncio. */
const MIDIA_PAGA = /^(cpc|ppc|paid|paid_social|paidsocial|paid-social)$/i;

/**
 * `utm_medium` que diz, por escrito, que NÃO foi anúncio. Só vale pro que
 * alguém DIGITOU na URL: `referral` e `direct` ficam de fora de propósito,
 * porque são o chute do `captureAttribution` quando não há `utm_medium` — e
 * anúncio etiquetado pela metade cai justamente aí.
 */
const MIDIA_ORGANICA = /^(organic|social|organic_social|organic-social|email)$/i;

function texto(valor: unknown): string | null {
  if (valor === null || valor === undefined) return null;
  const t = String(valor).trim();
  return t || null;
}

export function classificarClique(attr: OrigemParaClassificar | null | undefined): CliqueClassificado {
  // `gbraid`/`wbraid` são o clique do Google em iOS/ITP — mesma plataforma.
  const gclid = texto(attr?.gclid) || texto(attr?.gbraid) || texto(attr?.wbraid);
  const fbclid = texto(attr?.fbclid);
  const midia = texto(attr?.medium) ?? '';
  const canal = texto(attr?.source);
  const temCampanha = Boolean(texto(attr?.campaign) || texto(attr?.id));

  const midiaPaga = MIDIA_PAGA.test(midia);
  const fbclidDeAnuncio = Boolean(fbclid) && temCampanha && !MIDIA_ORGANICA.test(midia);

  if (gclid || midiaPaga || fbclidDeAnuncio) {
    return {
      pago: true,
      // Os dois ids ao mesmo tempo só acontece com URL montada na mão; o
      // Google ganha por ser o que reescreve a URL de destino sozinho.
      plataforma: gclid ? 'google' : fbclid ? 'meta' : (canal ?? 'nao-identificada'),
    };
  }

  /**
   * `fbclid` sem prova de anúncio: NÃO é pago, mas continua sendo Meta — o id
   * prova que o clique saiu do Facebook ou do Instagram. Sem carimbar a
   * plataforma, a visita que chega sem referrer (o navegador embutido dos dois
   * apps costuma não mandar) cairia em "direto", que é o contrário do que
   * aconteceu.
   */
  if (fbclid) return { pago: false, plataforma: 'meta' };

  return { pago: false, plataforma: null };
}
