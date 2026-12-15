'use client';

/**
 * /retaguarda/cliques-lojas
 *
 * Quantas pessoas pediram rota, chamaram no WhatsApp, abriram o Instagram ou
 * ligaram — LOJA POR LOJA, no período escolhido.
 *
 * Pedido do dono em 13/08/2026. A página /lojas do site tinha esses quatro
 * botões em 14 unidades e nenhum deles disparava evento: o clique que mais
 * aproxima cliente de loja física era o único sem medida em todo o sistema.
 *
 * Por que a tela existe em vez de "olhe no GA4": o dado é gravado no NOSSO
 * Postgres (`site_store_clicks`), então não depende de cota de API, não sofre
 * amostragem do Google e fica ao lado do resto da operação. O evento continua
 * indo pro GA4 em paralelo — aqui é a cópia que é nossa.
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle, ArrowLeft, BadgeCheck, CreditCard, Eye, Gauge, Instagram, Loader2, MapPin,
  MessageCircle, Phone, RefreshCw, ShoppingBag, ShoppingCart, Users, X,
} from 'lucide-react';
import { api } from '@/lib/api';

type Linha = {
  loja: string;
  comoChegar: number;
  whatsapp: number;
  instagram: number;
  telefone: number;
  total: number;
  pessoas: number;
};

type Resposta = { de: string; ate: string; totalCliques: number; linhas: Linha[] };

/**
 * "Quantas pessoas estão no site AGORA" (pergunta do dono, 13/08). Vem de
 * `site_eventos` — o nosso Postgres, não o GA4 (que mistura o site novo com o
 * WordPress no mesmo stream). Sessão com evento nos últimos 5 min = pessoa
 * navegando agora.
 *
 * PESSOA, não sessão (16/08): robô que roda JavaScript ganha sessão nova a
 * cada acesso e chegou a responder por 25 das 26 "pessoas" numa manhã. O
 * backend agora separa os dois — e o robô aparece na tela em vez de sumir,
 * porque saber que estão varrendo o site é informação.
 */
type Agora = {
  ativos5min: number;
  ativos30min: number;
  sessoesHoje: number;
  pageViewsHoje: number;
  robos5min: number;
  robosHoje: number;
  quemSaoOsRobos: Array<{ nome: string; acessos: number }>;
  paginasQuentes: Array<{ path: string; pessoas: number }>;
};

/**
 * O FUNIL DE VENDA (dono, 13/08: "preciso destes dados na tela de cliques —
 * add cart, initiate checkout, etc"). Mesmo período De/Até dos cliques; conta
 * todo mundo (com e sem aceite do banner) porque vem de `site_eventos`.
 */
type EtapaFunil = { evento: string; eventos: number; pessoas: number; valor?: number };
type DiagnosticoFunil = {
  evento: string;
  codigo: string;
  campo: string | null;
  pessoas: number;
  eventos: number;
};
type LinhaJornada = {
  evento: string;
  chegaram: number;
  avancaram: number | null;
  abandonaram: number;
  taxaAvanco: number | null;
  taxaPerda: number | null;
};
type ProblemaJornada = {
  evento: string;
  codigo: string;
  campo: string | null;
  pessoas: number;
  ocorrencias: number;
  recuperadas: number;
};
type InteracaoJornada = {
  evento: string;
  codigo: string;
  campo: string | null;
  pessoas: number;
  interacoes: number;
};
type ResumoJornada = {
  maiorPerda: LinhaJornada | null;
  sessoesComProblema: number;
  sessoesRecuperadas: number;
  pixPendente: number;
  amostraPequena: boolean;
};
type AlertaCheckout = {
  sessionId: string;
  etapa: string;
  pagamento: string;
  codigo: string;
  pedido: string | null;
  tentativas: number;
  primeiraFalha: string;
  ultimaFalha: string;
};
/**
 * O tráfego que entra pela página das LOJAS (anúncio de loja física).
 *
 * Ele sai do funil de e-commerce de propósito — não veio comprar no site, e
 * contá-lo lá dentro afunda a conversão com quem nunca teve essa intenção. A
 * conversão DELE é outra: falar com a loja.
 */
type TrafegoLojas = {
  pessoas: number;
  contataram: number;
  contatos: { whatsapp: number; comoChegar: number; telefone: number; instagram: number };
  navegaram: { viramPeca: number; sacola: number; checkout: number; compraram: number };
  valorComprado: number;
  porUnidade: Array<{ loja: string; contatos: number }>;
  porCampanha: Array<{
    campanha: string;
    canal: string | null;
    /** `campaign.id` — a chave que casa com o espelho de gasto. */
    utmId: string | null;
    pessoas: number;
    contataram: number;
    /**
     * `null` = o espelho não conhece essa campanha (visita orgânica, link sem
     * `utm_id`, conta de anúncio que ninguém coleta). NÃO é zero — escrever
     * "R$ 0,00" num anúncio que custou dinheiro é pior que dizer "—".
     */
    gasto: number | null;
  }>;
};
/** Tráfego pago, orgânico ou direto — o primeiro nível da cascata. */
type Trafego = 'pago' | 'organico' | 'direto';
/**
 * Uma combinação que EXISTE no período, com o tamanho dela. A cascata inteira
 * é montada a partir desta lista — o backend manda as combinações do período
 * cheio, nunca do recorte atual, senão escolher uma campanha apagaria as
 * outras da lista e não teria como voltar.
 */
type OpcaoSegmento = {
  trafego: Trafego;
  plataforma: string | null;
  campanha: string | null;
  /** `campaign.id` — a chave que casa gasto e receita. */
  utmId: string | null;
  pessoas: number;
  gasto: number;
  receita: number;
  pedidos: number;
  /**
   * O QUE A PLATAFORMA DIZ que converteu. `null` = ela não reporta isso pra
   * gente (hoje o Meta), e null NÃO é zero. Só o Google preenche, porque é do
   * lado dele que a NOSSA receita ainda não casa — o link do Google não
   * carrega `utm_id`, então o número dele é a única resposta que existe.
   */
  convPlataforma: number | null;
  valorPlataforma: number | null;
  /** De qual espelho veio o gasto: 'meta' | 'google' | null. */
  fonteGasto: string | null;
};
/** Espelho de gasto ligado por plataforma — `false` é "não sabemos", não "zero". */
type GastoConfigurado = { meta: boolean; google: boolean };
/** Espelho COM credencial mas parado (token vencido): desde quando e por quê. */
type EspelhoParado = { desde: string | null; motivo: string } | null;
/**
 * `metaLoja` é a conta de anúncio das LOJAS FÍSICAS — não entra no ROAS do
 * site, só no custo por contato do quadro "tráfego de lojas". Por isso o aviso
 * dela mora naquele quadro e não nas pílulas de tráfego (15/12/2026: a conta de
 * loja sem acesso apagava o ROAS do Meta inteiro, que estava chegando certo).
 */
type GastoParado = { meta?: EspelhoParado; google?: EspelhoParado; metaLoja?: EspelhoParado };
type RespostaFunil = {
  de: string;
  ate: string;
  segmentos?: OpcaoSegmento[];
  gastoConfigurado?: GastoConfigurado;
  gastoParado?: GastoParado;
  /** Anúncios marcados como "de lojas" — sessão deles é tráfego de lojas, entre por onde entrar. */
  campanhasDeLojas?: string[];
  etapas: EtapaFunil[];
  diagnosticos?: DiagnosticoFunil[];
  faturamento?: { pedidos: number; valor: number };
  alertasCheckout?: AlertaCheckout[];
  trafegoLojas?: TrafegoLojas;
  jornada?: LinhaJornada[];
  problemas?: ProblemaJornada[];
  interacoes?: InteracaoJornada[];
  resumo?: ResumoJornada;
};

/**
 * Data 'YYYY-MM-DD' SEMPRE em Brasília, independente do fuso do PC. Era
 * `d.toISOString().slice(0,10)` — UTC: depois das 21h de Brasília o "Hoje"
 * pulava pra amanhã e a tela abria vazia. `en-CA` formata como YYYY-MM-DD.
 */
const fmtDataBr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' });
const iso = (d: Date) => fmtDataBr.format(d);
const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const ROTULO_TRAFEGO: Record<Trafego, string> = {
  pago: 'Tráfego pago',
  organico: 'Orgânico e indicação',
  direto: 'Direto',
};

/** Nome bonito só pros que a gente conhece; o resto sai como veio do UTM. */
const ROTULO_PLATAFORMA: Record<string, string> = {
  google: 'Google',
  meta: 'Meta',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  whatsapp: 'WhatsApp',
};

/**
 * O NOME DA CAMPANHA, LEGÍVEL.
 *
 * Duas sujeiras chegam aqui, de origens diferentes:
 *
 * 1. CODIFICAÇÃO DUPLA do Meta — `%7CSITENOVO%7C+Vendas+Capitais` em vez de
 *    `|SITENOVO| Vendas Capitais`. Corrigido na origem (`decodificaUtm`, no
 *    site), mas as linhas gravadas ANTES do conserto continuam tortas no
 *    banco. Este decode existe pra elas: é leitura, não regravação.
 *
 * 2. ID NO LUGAR DO NOME — anúncio etiquetado com `utm_campaign={{campaign.id}}`
 *    manda `52531954165766`. Aqui não dá pra adivinhar o nome, então a tela
 *    ASSUME o buraco em vez de mostrar um número solto: quem lê entende que
 *    falta arrumar a etiqueta daquele anúncio, e não que a campanha se chama
 *    assim.
 */
function rotuloCampanha(valor: string): string {
  let texto = valor;
  for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/.test(texto); i += 1) {
    try {
      texto = decodeURIComponent(texto.replace(/\+/g, ' '));
    } catch {
      break;
    }
  }
  // Sobrou `+` e nenhum espaço: era espaço codificado (ver `decodificaUtm`).
  if (texto.includes('+') && !texto.includes(' ')) texto = texto.replace(/\+/g, ' ');
  texto = texto.trim();
  // Só dígitos = é o ID da campanha, não o nome dela.
  if (/^\d{6,}$/.test(texto)) return `sem nome (ID ${texto.slice(-6)})`;
  return texto || valor;
}

/** Um degrau da cascata. Vazio some — degrau com uma opção só não é escolha. */
/** Uma opção de degrau, com o dinheiro que ela moveu. */
type Opcao = {
  valor: string;
  pessoas: number;
  gasto: number;
  receita: number;
  /** Plataformas que caem nesta opção — é o que diz se falta espelho de gasto. */
  plataformas: string[];
  /** Conversões que a plataforma reporta, e quem é ela. Null = não reporta. */
  convPlataforma: number | null;
  valorPlataforma: number | null;
  /** Quem forneceu o GASTO deste grupo. */
  fontes: string[];
  /**
   * Quem forneceu a CONVERSÃO — e é diferente de `fontes` de propósito.
   *
   * Só o Google reporta conversão pra gente; o Meta manda NULL. Numa pílula
   * agregada com gasto das duas, usar `fontes` fazia a tela escrever "Meta e
   * Google conta 15 conv" — creditando ao Meta um número que é 100% do Google.
   * Autoria errada num número é pior que número ausente: vira decisão.
   */
  fontesConv: string[];
};

const OPCAO_VAZIA = (valor: string): Opcao => ({
  valor,
  pessoas: 0,
  gasto: 0,
  receita: 0,
  plataformas: [],
  convPlataforma: null,
  valorPlataforma: null,
  fontes: [],
  fontesConv: [],
});

/** Soma que preserva o null: null + 3 = 3, null + null = null. */
const somaOuNull = (a: number | null, b: number | null): number | null =>
  a == null && b == null ? null : (a ?? 0) + (b ?? 0);

const juntar = (a: string[], b: Array<string | null>): string[] =>
  Array.from(new Set([...a, ...b.filter((x): x is string => Boolean(x))]));

const acumular = (s: Opcao, o: Omit<Opcao, 'valor'>): Opcao => ({
  valor: s.valor,
  pessoas: s.pessoas + o.pessoas,
  gasto: s.gasto + o.gasto,
  receita: s.receita + o.receita,
  plataformas: juntar(s.plataformas, o.plataformas),
  convPlataforma: somaOuNull(s.convPlataforma, o.convPlataforma),
  valorPlataforma: somaOuNull(s.valorPlataforma, o.valorPlataforma),
  fontes: juntar(s.fontes, o.fontes),
  fontesConv: juntar(s.fontesConv, o.fontesConv),
});

/**
 * AS PLATAFORMAS DESTA OPÇÃO QUE NÃO TÊM ESPELHO DE GASTO.
 *
 * Existe pra tela conseguir dizer "não sabemos" em vez de deixar o leitor
 * concluir "não gastou". Enquanto só o Meta tinha integração, a pílula do
 * Google saía com a receita nua e sem ROAS — visualmente idêntica a uma
 * campanha que não custou nada. Meses parecendo campanha ruim, quando o que
 * faltava era credencial.
 *
 * Só fala das duas que a gente SABE integrar. Origem orgânica (WhatsApp,
 * indicação) não tem gasto pra configurar, e avisar ali seria alarme falso.
 */
const PLATAFORMAS_COM_ESPELHO = ['google', 'meta'] as const;

/**
 * POR QUE esta plataforma está sem gasto — em palavras que mandam pro lugar
 * certo. "Não configurado" manda procurar credencial; "parado desde 15/10 —
 * token vencido" manda TROCAR a que existe. Foi a diferença que faltou em
 * 15/10/2026: o token do Meta venceu, o espelho parou, e a tela seguiu 52 dias
 * fazendo conta como se o gasto do Meta fosse zero.
 */
function avisoSemGasto(p: string, parado?: GastoParado): string {
  const nome = ROTULO_PLATAFORMA[p] ?? p;
  const info = parado?.[p as 'google' | 'meta'];
  if (!info) return `gasto do ${nome} não configurado`;
  const desde = info.desde
    ? ` desde ${new Date(info.desde).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })}`
    : '';
  return `gasto do ${nome} PARADO${desde} — ${info.motivo}`;
}
function semEspelhoDeGasto(o: Opcao, cfg?: GastoConfigurado): string[] {
  if (!cfg) return [];
  return o.plataformas
    .map((p) => p.toLowerCase())
    .filter((p): p is 'google' | 'meta' =>
      (PLATAFORMAS_COM_ESPELHO as readonly string[]).includes(p),
    )
    .filter((p) => !cfg[p]);
}

/**
 * ROAS só existe onde houve gasto.
 *
 * Direto e orgânico não custam anúncio: mostrar "ROAS 0" ou "∞" ali seria
 * inventar. Devolve null e a pílula só exibe a receita.
 */
function roasDe(o: { gasto: number; receita: number }): number | null {
  return o.gasto > 0 ? o.receita / o.gasto : null;
}

/** R$ curto pra caber na pílula: 1.239,57 → "1,2 mil". */
function brlCurto(n: number): string {
  if (n >= 1000) return `${(n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`;
  return n.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
}

function Degrau({
  titulo,
  opcoes,
  valor,
  onEscolher,
  rotulo = (v: string) => v,
  gastoConfigurado,
  gastoParado,
}: {
  titulo: string;
  opcoes: Opcao[];
  valor: string | null;
  onEscolher: (v: string | null) => void;
  rotulo?: (v: string) => string;
  gastoConfigurado?: GastoConfigurado;
  gastoParado?: GastoParado;
}) {
  if (!opcoes.length) return null;
  const total = opcoes.reduce(acumular, OPCAO_VAZIA('Tudo'));
  const pilula = (ativo: boolean) =>
    `px-3 py-1.5 rounded-xl border text-sm text-left transition ${
      ativo
        ? 'border-[#B8912B] bg-[#FBF6E6] text-[#8C7325] font-semibold'
        : 'border-[#E7E2D8] text-slate-600 hover:bg-[#FBF6E6]'
    }`;

  /**
   * A SEGUNDA LINHA DA PÍLULA: o dinheiro — e, quando ele falta, POR QUÊ.
   *
   * Três coisas diferentes podem aparecer aqui, e a tela nunca deixa duas
   * virarem a mesma:
   *  · `gasto → receita · ROAS` — o caso completo, com espelho e com pedido
   *    casado por `utm_id`.
   *  · "gasto do Google não configurado" — não temos a credencial. É ausência
   *    de dado, não campanha sem retorno.
   *  · "o Google conta N conv · R$ X" — a plataforma reporta e a nossa receita
   *    não casa (falta `utm_id={campaignid}` no link). Mostrar o número dele é
   *    melhor que mostrar zero, contanto que fique claro de quem é o número.
   */
  const dinheiro = (o: Opcao) => {
    const cegas = semEspelhoDeGasto(o, gastoConfigurado);
    /**
     * ROAS SÓ QUANDO O GASTO INTEIRO É CONHECIDO.
     *
     * Visto na tela em 22/08: a pílula "Tudo" mostrava `R$ 1,7 mil → R$ 6,8 mil
     * · 4,01x` com o Google sem espelho — ou seja, dividia a receita dos DOIS
     * pelo gasto de UM. O aviso "gasto do Google não configurado" estava logo
     * abaixo, e ainda assim o número saía inflado; e número com nota de rodapé
     * é citado sem a nota. Some o múltiplo, ficam o gasto e a receita, que são
     * verdade. Mesma regra do resto desta tela: melhor faltar que mentir.
     */
    const roas = cegas.length ? null : roasDe(o);
    // A receita da plataforma só entra quando a NOSSA não casou: com as duas
    // presentes a pílula viraria um quebra-cabeça de qual é qual.
    const mostraPlataforma = o.valorPlataforma != null && o.receita === 0;
    if (!o.gasto && !o.receita && !cegas.length && !mostraPlataforma) return null;
    // `fontesConv`, NUNCA `fontes`: quem pagou não é necessariamente quem
    // reportou. Com as duas plataformas gastando e só o Google reportando,
    // `fontes` faria a tela escrever "Meta e Google conta 15 conv".
    const donos = (o.fontesConv.length ? o.fontesConv : ['a plataforma'])
      .map((f) => ROTULO_PLATAFORMA[f] ?? f)
      .join(' e ');
    return (
      <>
        {(o.gasto > 0 || o.receita > 0) && (
          <span className="block text-[11px] leading-tight tabular-nums text-slate-400">
            {o.gasto > 0 && <>R$ {brlCurto(o.gasto)} → </>}
            <span className="text-[#2E7D46] font-semibold">R$ {brlCurto(o.receita)}</span>
            {roas !== null && (
              <span className={`ml-1 font-bold ${roas >= 1 ? 'text-[#8C7325]' : 'text-rose-600'}`}>
                · {roas.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}x
              </span>
            )}
          </span>
        )}
        {cegas.length > 0 && (
          <span className="block text-[11px] leading-tight text-amber-700">
            {cegas.map((p) => avisoSemGasto(p, gastoParado)).join(' · ')}
          </span>
        )}
        {mostraPlataforma && (
          <span className="block text-[11px] leading-tight tabular-nums text-slate-400">
            {donos} conta{' '}
            {(o.convPlataforma ?? 0).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} conv ·
            R$ {brlCurto(o.valorPlataforma ?? 0)}
          </span>
        )}
      </>
    );
  };

  return (
    <div className="flex flex-wrap items-start gap-2">
      <span className="mt-1.5 w-20 shrink-0 text-xs font-semibold uppercase tracking-wide text-slate-400">
        {titulo}
      </span>
      <button className={pilula(valor === null)} onClick={() => onEscolher(null)}>
        Tudo <span className="tabular-nums text-slate-400">{total.pessoas}</span>
        {dinheiro(total)}
      </button>
      {opcoes.map((o) => (
        <button key={o.valor} className={pilula(valor === o.valor)} onClick={() => onEscolher(o.valor)}>
          {rotulo(o.valor)} <span className="tabular-nums text-slate-400">{o.pessoas}</span>
          {dinheiro(o)}
        </button>
      ))}
    </div>
  );
}

/**
 * A CASCATA — tudo → tráfego pago → Google/Meta → campanha.
 *
 * Pedido do dono (16/08). Ela filtra o RELATÓRIO INTEIRO, não um quadro: a
 * pergunta é "como é o funil do público desse anúncio", e isso só responde se
 * visita, sacola, checkout e compra vierem todos do mesmo recorte.
 *
 * Cada degrau só aparece depois do de cima estar escolhido — é o que faz dela
 * uma cascata e não três filtros soltos. Trocar um degrau limpa os de baixo,
 * senão sobraria uma campanha do Meta selecionada embaixo de "Google".
 *
 * O número em cada pílula é gente, não evento: dá pra ver o tamanho da fatia
 * antes de clicar e não cair num funil de 3 pessoas sem perceber.
 */
function Cascata({
  opcoes,
  trafego,
  plataforma,
  campanha,
  onMudar,
  gastoConfigurado,
  gastoParado,
}: {
  opcoes: OpcaoSegmento[];
  trafego: Trafego | null;
  plataforma: string | null;
  campanha: string | null;
  onMudar: (s: { trafego: Trafego | null; plataforma: string | null; campanha: string | null }) => void;
  gastoConfigurado?: GastoConfigurado;
  gastoParado?: GastoParado;
}) {
  const somar = (
    linhas: OpcaoSegmento[],
    chave: (o: OpcaoSegmento) => string | null,
  ): Opcao[] => {
    const mapa = new Map<string, Opcao>();
    for (const o of linhas) {
      const k = chave(o);
      if (!k) continue;
      mapa.set(
        k,
        acumular(mapa.get(k) ?? OPCAO_VAZIA(k), {
          pessoas: o.pessoas,
          gasto: o.gasto,
          receita: o.receita,
          // Só tráfego PAGO entra na conta de "falta espelho de gasto".
          // Orgânico e direto não têm gasto pra configurar, e o aviso ali
          // seria alarme falso — a regra da fila de tarefas da loja vale aqui
          // também: alarme falso mata a confiança na tela inteira.
          plataformas: o.trafego === 'pago' && o.plataforma ? [o.plataforma] : [],
          convPlataforma: o.convPlataforma,
          valorPlataforma: o.valorPlataforma,
          fontes: o.fonteGasto ? [o.fonteGasto] : [],
          // A autoria do NÚMERO DE CONVERSÃO, não a do gasto: só entra quem de
          // fato reportou conversão nesta linha.
          fontesConv:
            o.fonteGasto && (o.convPlataforma != null || o.valorPlataforma != null)
              ? [o.fonteGasto]
              : [],
        }),
      );
    }
    return Array.from(mapa.values()).sort(
      (a, b) => b.pessoas - a.pessoas || a.valor.localeCompare(b.valor),
    );
  };

  const nivel1 = somar(opcoes, (o) => o.trafego);
  const doTrafego = trafego ? opcoes.filter((o) => o.trafego === trafego) : [];
  const nivel2 = somar(doTrafego, (o) => o.plataforma);
  const daPlataforma = plataforma ? doTrafego.filter((o) => o.plataforma === plataforma) : [];
  const nivel3 = somar(daPlataforma, (o) => o.campanha);
  const filtrando = Boolean(trafego || plataforma || campanha);

  return (
    <div className="bg-white border border-[#E7E2D8] rounded-xl p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold text-slate-800 text-sm">De onde veio quem estou olhando</h2>
          <p className="text-xs text-slate-500">
            Filtra o relatório inteiro — funil, jornada e problemas.
          </p>
        </div>
        {filtrando && (
          <button
            onClick={() => onMudar({ trafego: null, plataforma: null, campanha: null })}
            className="px-3 py-1 rounded-full border border-[#E7E2D8] text-slate-500 hover:bg-[#FBF6E6] text-sm shrink-0"
          >
            Limpar
          </button>
        )}
      </div>

      <Degrau
        titulo="Tráfego"
        opcoes={nivel1}
        valor={trafego}
        gastoConfigurado={gastoConfigurado}
        gastoParado={gastoParado}
        rotulo={(v) => ROTULO_TRAFEGO[v as Trafego] ?? v}
        onEscolher={(v) =>
          onMudar({ trafego: (v as Trafego) ?? null, plataforma: null, campanha: null })
        }
      />
      {trafego && (
        <Degrau
          titulo="Origem"
          opcoes={nivel2}
          valor={plataforma}
          gastoConfigurado={gastoConfigurado}
          gastoParado={gastoParado}
          rotulo={(v) => ROTULO_PLATAFORMA[v.toLowerCase()] ?? v}
          onEscolher={(v) => onMudar({ trafego, plataforma: v, campanha: null })}
        />
      )}
      {trafego && plataforma && (
        <Degrau
          titulo="Campanha"
          opcoes={nivel3}
          valor={campanha}
          gastoConfigurado={gastoConfigurado}
          gastoParado={gastoParado}
          rotulo={rotuloCampanha}
          onEscolher={(v) => onMudar({ trafego, plataforma, campanha: v })}
        />
      )}

      {!opcoes.length && (
        <p className="text-xs text-slate-500">
          Nenhuma origem gravada neste período. O UTM só passou a ser guardado
          em 16/08/2026 — antes disso ele chegava e era descartado, então
          período anterior aparece vazio aqui.
        </p>
      )}
      {filtrando && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          A origem vale por 30 dias no navegador, igual ao Meta e ao GA4 (último
          clique). &quot;Campanha X&quot; quer dizer <strong>o último anúncio que
          essa pessoa clicou foi o X</strong> — não que esta visita veio dele. O
          faturamento sai da tela enquanto há filtro: ele vem do pedido, que não
          guarda sessão, e não dá pra recortar por campanha.
        </p>
      )}
    </div>
  );
}

export default function CliquesLojasPage() {
  // ABRE EM HOJE (dono, 15/08): a pergunta de todo dia é "como foi HOJE?", não
  // "os últimos 30 dias". Os atalhos e o "Limpar (30 dias)" seguem na mão.
  const [de, setDe] = useState(() => iso(new Date()));
  const [ate, setAte] = useState(() => iso(new Date()));
  const [dados, setDados] = useState<Resposta | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState('');
  /** Separado do `erro` geral: o funil pode cair sozinho e a tela continua. */
  const [erroFunil, setErroFunil] = useState('');
  const [agora, setAgora] = useState<Agora | null>(null);
  const [funil, setFunil] = useState<RespostaFunil | null>(null);
  // A cascata. Os três juntos num estado só porque nunca mudam sozinhos:
  // trocar o de cima limpa os de baixo, e dois `useState` separados abririam
  // a janela pra um render com "campanha do Meta" embaixo de "Google".
  const [seg, setSeg] = useState<{
    trafego: Trafego | null;
    plataforma: string | null;
    campanha: string | null;
  }>({ trafego: null, plataforma: null, campanha: null });

  /**
   * O card ao vivo se atualiza sozinho a cada 20s — "agora" com botão de
   * atualizar seria um contrassenso. Falha fica muda de propósito: o resto da
   * tela continua servindo, e o card mostra o último número que teve.
   */
  useEffect(() => {
    let vivo = true;
    const busca = () =>
      api<Agora>('/site-metrics/agora')
        .then((r) => { if (vivo) setAgora(r); })
        .catch(() => {});
    busca();
    const timer = setInterval(busca, 20_000);
    return () => { vivo = false; clearInterval(timer); };
  }, []);

  const carregar = useCallback(async () => {
    setCarregando(true);
    setErro('');
    setErroFunil('');
    try {
      const qs = new URLSearchParams();
      if (de) qs.set('de', de);
      if (ate) qs.set('ate', ate);
      const sufixo = qs.toString() ? `?${qs}` : '';
      // A cascata vale só pro funil. A lista de cliques por loja é outra
      // pergunta ("qual unidade recebeu contato") e não se recorta por campanha.
      const qsFunil = new URLSearchParams(qs);
      if (seg.trafego) qsFunil.set('trafego', seg.trafego);
      if (seg.plataforma) qsFunil.set('plataforma', seg.plataforma);
      if (seg.campanha) qsFunil.set('campanha', seg.campanha);
      const sufixoFunil = qsFunil.toString() ? `?${qsFunil}` : '';
      /**
       * Funil em paralelo e tolerante: se falhar, a tela de cliques segue de
       * pé. Mas o erro APARECE — em 16/08 uma CTE duplicada derrubou o
       * endpoint e este `catch` mudo transformou o 500 num relatório vazio,
       * com cara de "não teve movimento hoje". Silêncio aqui é pior que a
       * falha: número errado não se anuncia sozinho.
       */
      const [r, f] = await Promise.all([
        api<Resposta>(`/site-metrics/lojas${sufixo}`),
        api<RespostaFunil>(`/site-metrics/funil${sufixoFunil}`).catch((e) => {
          setErroFunil(e?.message || 'não consegui carregar o funil');
          return null;
        }),
      ]);
      setDados(r);
      setFunil(f);
    } catch (e: any) {
      setErro(e?.message || 'Não consegui carregar');
    } finally {
      setCarregando(false);
    }
  }, [de, ate, seg]);

  useEffect(() => { carregar(); }, [carregar]);

  /**
   * MARCAR/DESMARCAR ANÚNCIO DE LOJAS (dono, 19/08). Salva a lista inteira e
   * recarrega o relatório — funil, jornada e quadro de lojas mudam juntos, e
   * é isso que a pessoa quer ver na hora: "saiu do funil?".
   */
  const [salvandoLojas, setSalvandoLojas] = useState(false);
  const salvarCampanhasDeLojas = useCallback(async (campanhas: string[]) => {
    setSalvandoLojas(true);
    try {
      await api('/site-metrics/campanhas-lojas', {
        method: 'POST',
        body: JSON.stringify({ campanhas }),
      });
      await carregar();
    } catch (e: any) {
      setErroFunil(e?.body?.message || e?.message || 'não consegui salvar a lista de anúncios de lojas');
    } finally {
      setSalvandoLojas(false);
    }
  }, [carregar]);

  /** Atalhos olham pra TRÁS — aqui o passado é que interessa, ao contrário da
   *  tela de contas a pagar, onde "7 dias" são os vencimentos que vêm. */
  const atalho = (qual: number | 'hoje' | 'ontem' | 'mes') => {
    const h = new Date();
    if (qual === 'hoje') { setDe(iso(h)); setAte(iso(h)); }
    else if (qual === 'ontem') {
      const o = new Date(h.getTime() - 86400000);
      setDe(iso(o)); setAte(iso(o));
    } else if (qual === 'mes') {
      setDe(iso(new Date(h.getFullYear(), h.getMonth(), 1)));
      setAte(iso(new Date(h.getFullYear(), h.getMonth() + 1, 0)));
    } else {
      setDe(iso(new Date(h.getTime() - qual * 86400000))); setAte(iso(h));
    }
  };

  const linhas = dados?.linhas ?? [];
  const soma = (campo: keyof Linha) =>
    linhas.reduce((s, l) => s + (Number(l[campo]) || 0), 0);

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      <div className="flex items-center gap-3">
        <Link href="/retaguarda" className="text-slate-500 hover:text-slate-800">
          <ArrowLeft className="w-5 h-5" />
        </Link>
        <div className="flex-1">
          <h1 className="text-xl font-bold text-slate-800">Cliques nas lojas</h1>
          <p className="text-sm text-slate-500">
            Quem pediu rota, chamou no WhatsApp ou abriu o Instagram — por unidade.
          </p>
        </div>
        <button
          onClick={carregar}
          className="px-3 py-2 rounded-lg border border-[#E7E2D8] hover:bg-[#FBF6E6] text-slate-600"
          title="Atualizar"
        >
          <RefreshCw className={`w-4 h-4 ${carregando ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* AGORA NO SITE — ao vivo, do nosso Postgres (não é GA4) */}
      <div className="bg-white border border-[#E7E2D8] rounded-xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="flex-1">
            <div className="flex items-center gap-2 text-xs font-bold tracking-wide text-slate-500 uppercase">
              <span className="relative flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
              </span>
              Agora no site
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-4xl font-extrabold text-slate-800 tabular-nums">
                {agora ? agora.ativos5min : '—'}
              </span>
              <span className="text-sm text-slate-500">
                {agora?.ativos5min === 1 ? 'pessoa navegando' : 'pessoas navegando'}
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              últimos 5 min · dado nosso, só do lurdsplussize.com.br · atualiza sozinho
            </p>

            {/**
             * O ROBÔ APARECE, NÃO SOME.
             *
             * Podia ser filtrado em silêncio, mas aí o número cairia sem
             * explicação e a primeira reação seria achar que o site perdeu
             * visita. Mostrando os dois lado a lado, a queda se explica
             * sozinha — e "quem" varreu é resposta útil (16/08: 25 das 26
             * "pessoas" da tela eram varredura na página das lojas).
             */}
            {!!agora?.robos5min && (
              <p className="text-xs text-slate-500 mt-1.5">
                <span className="font-semibold text-slate-600">
                  +{agora.robos5min} {agora.robos5min === 1 ? 'robô' : 'robôs'}
                </span>{' '}
                agora (fora da conta)
                {!!agora.robosHoje && ` · ${agora.robosHoje} hoje`}
                {!!agora.quemSaoOsRobos?.length && (
                  <span className="text-slate-400">
                    {' — '}
                    {agora.quemSaoOsRobos
                      .slice(0, 4)
                      .map((r) => `${r.nome} (${r.acessos})`)
                      .join(' · ')}
                  </span>
                )}
              </p>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3 sm:w-auto w-full">
            {[
              { rotulo: 'Últimos 30 min', valor: agora?.ativos30min },
              { rotulo: 'Visitas hoje', valor: agora?.sessoesHoje },
              { rotulo: 'Páginas vistas hoje', valor: agora?.pageViewsHoje },
            ].map((m) => (
              <div key={m.rotulo} className="rounded-lg border border-[#E7E2D8] px-3 py-2 text-center">
                <div className="text-lg font-bold text-slate-700 tabular-nums">{m.valor ?? '—'}</div>
                <div className="text-[11px] text-slate-500 leading-tight">{m.rotulo}</div>
              </div>
            ))}
          </div>
        </div>

        {!!agora?.paginasQuentes?.length && (
          <div className="mt-3 pt-3 border-t border-[#F1EDE3]">
            <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
              Onde elas estão
            </div>
            <div className="flex flex-wrap gap-1.5">
              {agora.paginasQuentes.slice(0, 6).map((p) => (
                <span
                  key={p.path}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#E7E2D8] bg-[#FAFAF7] px-2.5 py-1 text-xs text-slate-600"
                  title={p.path}
                >
                  <span className="font-semibold text-slate-700">{p.pessoas}</span>
                  <span className="max-w-[220px] truncate">{p.path}</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* filtros — De/Até + atalhos, padrão de toda tela com período */}
      <div className="bg-white border border-[#E7E2D8] rounded-xl p-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="text-slate-500 font-semibold">De</label>
          <input
            type="date" value={de} onChange={(e) => setDe(e.target.value)}
            className="border border-[#E7E2D8] rounded-lg px-2 py-1"
          />
          <label className="text-slate-500 font-semibold">Até</label>
          <input
            type="date" value={ate} onChange={(e) => setAte(e.target.value)}
            className="border border-[#E7E2D8] rounded-lg px-2 py-1"
          />
          <button onClick={() => atalho('hoje')} className="px-3 py-1 rounded-full border border-[#E7E2D8] hover:bg-[#FBF6E6] font-semibold text-slate-600">Hoje</button>
          <button onClick={() => atalho('ontem')} className="px-3 py-1 rounded-full border border-[#E7E2D8] hover:bg-[#FBF6E6] font-semibold text-slate-600">Ontem</button>
          <button onClick={() => atalho(7)} className="px-3 py-1 rounded-full border border-[#E7E2D8] hover:bg-[#FBF6E6] font-semibold text-slate-600">7 dias</button>
          <button onClick={() => atalho('mes')} className="px-3 py-1 rounded-full border border-[#E7E2D8] hover:bg-[#FBF6E6] font-semibold text-slate-600">Mês</button>
          <button onClick={() => { setDe(''); setAte(''); }} className="px-3 py-1 rounded-full border border-[#E7E2D8] hover:bg-[#FBF6E6] text-slate-500">Limpar (30 dias)</button>
        </div>
      </div>

      {/* O funil caiu sozinho: diz isso, em vez de mostrar relatório vazio,
          que se confunde com "não teve movimento". */}
      {erroFunil && (
        <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <div>
            <p className="font-semibold">O relatório de conversão não carregou.</p>
            <p className="text-rose-700">
              Os números abaixo são só dos cliques de loja — o funil, a jornada e os
              problemas estão FORA DO AR neste momento, não zerados. ({erroFunil})
            </p>
          </div>
        </div>
      )}

      {/* A CASCATA — colada no filtro de data, porque as duas respondem "de
          quem é esse número": uma recorta o quando, a outra o quem. */}
      <Cascata
        opcoes={funil?.segmentos ?? []}
        trafego={seg.trafego}
        plataforma={seg.plataforma}
        campanha={seg.campanha}
        onMudar={setSeg}
        gastoConfigurado={funil?.gastoConfigurado}
        gastoParado={funil?.gastoParado}
      />

      {/* O FUNIL — acima do bloco de cliques de propósito: dia sem clique de
          loja ainda tem funil, e um não pode esconder o outro. */}
      {funil && <FunilSite
        etapas={funil.etapas}
        diagnosticos={funil.diagnosticos ?? []}
        faturamento={funil.faturamento}
        alertasCheckout={funil.alertasCheckout ?? []}
        jornada={funil.jornada ?? []}
        problemas={funil.problemas ?? []}
        interacoes={funil.interacoes ?? []}
        resumo={funil.resumo}
      />}

      {/* Logo abaixo do funil, e não numa aba escondida: é aqui que a pessoa
          entende POR QUE o número do funil mudou de tamanho. */}
      {funil?.trafegoLojas && (
        <TrafegoDeLojas dados={funil.trafegoLojas} gastoParado={funil.gastoParado?.metaLoja} />
      )}

      {/* QUAIS ANÚNCIOS SÃO "DE LOJAS" — fica colado no quadro acima porque é
          a regra que o alimenta. Aparece mesmo sem ninguém no quadro: é daqui
          que se marca o primeiro. */}
      {funil && (
        <AnunciosDeLojas
          marcadas={funil.campanhasDeLojas ?? []}
          opcoes={funil.segmentos ?? []}
          salvando={salvandoLojas}
          onSalvar={salvarCampanhasDeLojas}
        />
      )}

      {erro && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-4 text-sm">{erro}</div>
      )}

      {carregando && !dados ? (
        <div className="flex items-center gap-2 text-slate-500 p-8 justify-center">
          <Loader2 className="w-5 h-5 animate-spin" /> Carregando…
        </div>
      ) : linhas.length === 0 ? (
        <div className="bg-white border border-[#E7E2D8] rounded-xl p-8 text-center space-y-2">
          <p className="font-semibold text-slate-700">Nenhum clique no período.</p>
          {/* Vazio aqui tem 3 causas legítimas e nenhuma é "quebrou". Dizer
              quais evita o chamado de "a tela não funciona". */}
          <p className="text-sm text-slate-500 max-w-xl mx-auto">
            A contagem começa na data em que esta medição entrou no ar — não é
            retroativa. Só conta quem aceitou o banner de cookies do site
            (exigência da LGPD), e o período pode simplesmente não ter tido
            clique.
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <Cartao titulo="Como chegar" valor={soma('comoChegar')} icone={<MapPin className="w-4 h-4" />} cor="text-slate-800" />
            <Cartao titulo="WhatsApp" valor={soma('whatsapp')} icone={<MessageCircle className="w-4 h-4" />} cor="text-[#2E7D46]" />
            <Cartao titulo="Instagram" valor={soma('instagram')} icone={<Instagram className="w-4 h-4" />} cor="text-slate-800" />
            <Cartao titulo="Telefone" valor={soma('telefone')} icone={<Phone className="w-4 h-4" />} cor="text-slate-800" />
            <Cartao titulo="Pessoas" valor={soma('pessoas')} icone={<Users className="w-4 h-4" />} cor="text-[#B8912B]" />
          </div>

          <div className="bg-white border border-[#E7E2D8] rounded-xl overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-[#FBF6E6] text-slate-600">
                <tr>
                  <th className="text-left px-4 py-3 font-semibold">Loja</th>
                  <th className="text-right px-4 py-3 font-semibold">Como chegar</th>
                  <th className="text-right px-4 py-3 font-semibold">WhatsApp</th>
                  <th className="text-right px-4 py-3 font-semibold">Instagram</th>
                  <th className="text-right px-4 py-3 font-semibold">Telefone</th>
                  <th className="text-right px-4 py-3 font-semibold">Total</th>
                  <th className="text-right px-4 py-3 font-semibold" title="Sessões distintas: quantas pessoas, não quantos cliques">
                    Pessoas
                  </th>
                </tr>
              </thead>
              <tbody>
                {linhas.map((l) => (
                  <tr key={l.loja} className="border-t border-[#E7E2D8] hover:bg-[#FBF6E6]/40">
                    <td className="px-4 py-3 font-semibold text-slate-800">
                      {/* "—" é o clique que não nasceu de uma unidade. Aparece
                          em vez de sumir, pra o total da tela bater. */}
                      {l.loja === '—' ? <span className="text-slate-400">Sem loja definida</span> : l.loja}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.comoChegar || '–'}</td>
                    <td className="px-4 py-3 text-right tabular-nums font-semibold text-[#2E7D46]">{l.whatsapp || '–'}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.instagram || '–'}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.telefone || '–'}</td>
                    <td className="px-4 py-3 text-right tabular-nums font-bold text-slate-800">{l.total}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-500">{l.pessoas || '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="text-xs text-slate-400">
            Contagem anônima: nenhum dado identifica a pessoa. Para saber QUEM
            chamou, a conversa está no WhatsApp da unidade.
          </p>
        </>
      )}
    </div>
  );
}

function Cartao({ titulo, valor, icone, cor }: { titulo: string; valor: number; icone: React.ReactNode; cor: string }) {
  return (
    <div className="bg-white border border-[#E7E2D8] rounded-xl p-4">
      <div className="flex items-center gap-2 text-slate-500 text-xs font-semibold uppercase tracking-wide">
        {icone} {titulo}
      </div>
      <div className={`mt-2 text-2xl font-bold tabular-nums ${cor}`}>{valor}</div>
    </div>
  );
}

/**
 * O funil da visita à compra, em PESSOAS (sessões) — o % de cada etapa é
 * sobre a anterior. Números pequenos embaixo são os toques (eventos).
 */
function FunilSite({
  etapas,
  diagnosticos,
  faturamento,
  alertasCheckout,
  jornada,
  problemas,
  interacoes,
  resumo,
}: {
  etapas: EtapaFunil[];
  diagnosticos: DiagnosticoFunil[];
  faturamento?: { pedidos: number; valor: number };
  alertasCheckout: AlertaCheckout[];
  jornada: LinhaJornada[];
  problemas: ProblemaJornada[];
  interacoes: InteracaoJornada[];
  resumo?: ResumoJornada;
}) {
  const por = new Map(etapas.map((e) => [e.evento, e]));
  const ordem = [
    { evento: 'page_view', titulo: 'Visitas', icone: <Users className="w-4 h-4" /> },
    { evento: 'view_item', titulo: 'Viram peça', icone: <Eye className="w-4 h-4" /> },
    { evento: 'add_to_cart', titulo: 'Sacola', icone: <ShoppingBag className="w-4 h-4" /> },
    { evento: 'begin_checkout', titulo: 'Checkout', icone: <ShoppingCart className="w-4 h-4" /> },
    { evento: 'add_payment_info', titulo: 'Pagamento', icone: <CreditCard className="w-4 h-4" /> },
    { evento: 'purchase', titulo: 'Compras', icone: <BadgeCheck className="w-4 h-4" /> },
  ];

  const [analisando, setAnalisando] = useState(false);

  /**
   * UM FUNIL SÓ NA TELA (dono, 16/08: "pode tirar os cards").
   *
   * Existiam DOIS: a fileira de cards saía do `funil()` (conta o evento que
   * de fato aconteceu) e a tabela "Onde a compra parou" sai da `jornada`
   * (cada sessão na etapa mais avançada, IMPUTANDO as anteriores). As duas
   * estão certas e discordam de propósito — a compra que chega pelo webhook
   * não tem `view_item` do navegador, então a tabela assume que ela viu a
   * peça e o card não conta. No dia 16/08 dava 153 contra 156.
   *
   * Duas definições de "viram peça" na mesma tela é uma a mais. Ficou a da
   * tabela, que é a que responde "onde a compra parou", e os cards saíram.
   *
   * A análise de conversão passa a ler a MESMA lista — antes ela lia os
   * cards, e teria continuado a divergir sozinha depois deles sumirem.
   */
  const rotuloEtapa = new Map(ordem.map((o) => [o.evento, o.titulo]));
  const etapasAnalise = jornada.length
    ? jornada.map((l) => ({
        evento: l.evento,
        titulo: rotuloEtapa.get(l.evento) ?? l.evento,
        pessoas: l.chegaram,
      }))
    : ordem.map((o) => ({
        evento: o.evento,
        titulo: o.titulo,
        pessoas: por.get(o.evento)?.pessoas ?? 0,
      }));
  const valorCompras = por.get('purchase')?.valor ?? 0;

  return (
    <div className="space-y-2">
      {/* O % de cada card responde "quanto passou daqui pra lá". O que ele NÃO
          responde é "isso é bom?" — pra isso é o botão, que põe cada etapa ao
          lado da faixa de mercado de moda feminina. */}
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-bold uppercase tracking-wide text-slate-500">
          Da visita à compra
        </h2>
        <button
          onClick={() => setAnalisando(true)}
          className="inline-flex items-center gap-2 rounded-lg border border-[#B8912B] bg-[#FBF6E6] px-3 py-2 text-sm font-bold text-[#8C7325] hover:bg-[#F6EBCD]"
        >
          <Gauge className="h-4 w-4" />
          Analisar conversão
        </button>
      </div>

      {analisando && (
        <AnaliseConversao
          etapas={etapasAnalise}
          faturamento={faturamento}
          valorCompras={valorCompras}
          aoFechar={() => setAnalisando(false)}
        />
      )}

      {/* O DINHEIRO, UMA VEZ SÓ.
          Eram dois valores na tela: este e o R$ do card Compras (a soma dos
          eventos `purchase` rastreados). Divergiam por motivo legítimo — o PIX
          pago hoje de um pedido de ontem conta no dia do PEDIDO aqui e no dia
          do PAGAMENTO lá —, mas dois números em verde a três centímetros um do
          outro só fazem duvidar dos dois. Ficou o do pedido pago, que é o
          dinheiro que entrou. */}
      {faturamento && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#CDE9D6] bg-[#F3FAF5] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-700">
            <BadgeCheck className="w-4 h-4 text-[#2E7D46]" />
            Faturamento do site no período
            <span className="font-normal text-slate-400">· pedidos pagos, o dinheiro de verdade</span>
          </div>
          <div className="text-right">
            <div className="text-xl font-bold text-[#2E7D46] tabular-nums">{brl(faturamento.valor)}</div>
            <div className="text-xs text-slate-400 tabular-nums">
              {faturamento.pedidos} pedido{faturamento.pedidos === 1 ? '' : 's'} pago{faturamento.pedidos === 1 ? '' : 's'}
            </div>
          </div>
        </div>
      )}

      <p className="text-xs text-slate-400">
        Funil em pessoas (sessões), contando todo mundo — com e sem aceite de cookies. Coleta
        desde 13/08/2026; período anterior aparece zerado. O % é sobre a etapa anterior.
        Compras = pagamento confirmado; o número fiscal é o da tela de Pedidos.{' '}
        <strong className="font-semibold text-slate-600">
          Quem entrou pela página das lojas — ou chegou por um anúncio marcado como &quot;de lojas&quot; — fica FORA desta conta
        </strong>{' '}
        — veio pra achar a loja, não pra comprar no site; está no quadro logo abaixo.{' '}
        <strong className="font-semibold text-slate-600">Robô também fica de fora</strong> — o de
        user-agent conhecido (Google, IA, SEO) e o disfarçado, que se entrega por carregar a página
        e ir embora sem rolar nem dar um segundo passo.{' '}
        {/* Sem esta frase a tela se contradiz sozinha: o card ao vivo lá em cima
            conta a rede inteira, este funil conta só quem veio comprar. Já
            aconteceu de "565 visitas hoje" aparecer em cima de "173 visitas". */}
        Por isso <strong className="font-semibold text-slate-600">este número é menor que o
        &quot;Visitas hoje&quot; do card ao vivo</strong> — lá entra o site todo, incluindo a
        página das lojas.
      </p>
      {jornada.length > 0 && resumo && (
        <RelatorioJornada
          jornada={jornada}
          problemas={problemas}
          interacoes={interacoes}
          resumo={resumo}
        />
      )}
      {alertasCheckout.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-amber-300 bg-white">
          <div className="flex items-start gap-3 border-b border-amber-200 bg-amber-50 px-4 py-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
            <div>
              <h2 className="font-semibold text-amber-950">Alertas de checkout</h2>
              <p className="text-xs text-amber-800">Sessões com duas ou mais falhas em até dez minutos.</p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-[#FBF6E6] text-slate-600">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">Última falha</th>
                  <th className="px-4 py-2.5 text-left font-semibold">Sessão</th>
                  <th className="px-4 py-2.5 text-left font-semibold">Etapa / pagamento</th>
                  <th className="px-4 py-2.5 text-left font-semibold">Código / pedido</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Tentativas</th>
                </tr>
              </thead>
              <tbody>
                {alertasCheckout.map((a) => (
                  <tr key={a.sessionId} className="border-t border-[#E7E2D8]">
                    <td className="whitespace-nowrap px-4 py-2.5 text-slate-600">
                      {new Date(a.ultimaFalha).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-600" title={a.sessionId}>
                      {a.sessionId.slice(0, 8)}…
                    </td>
                    <td className="px-4 py-2.5 text-slate-700">{a.etapa} · {rotuloCodigo(a.pagamento)}</td>
                    <td className="px-4 py-2.5 text-slate-700">
                      {rotuloCodigo(a.codigo)}{a.pedido ? ` · ${a.pedido}` : ''}
                    </td>
                    <td className="px-4 py-2.5 text-right font-bold tabular-nums text-amber-800">{a.tentativas}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {jornada.length === 0 && diagnosticos.length > 0 && (
        <div className="bg-white border border-[#E7E2D8] rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E7E2D8]">
            <h2 className="font-semibold text-slate-800">Diagnóstico das decisões e falhas</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Mostra onde a cliente parou, sem armazenar dados pessoais ou dados do cartão.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-[#FBF6E6] text-slate-600">
                <tr>
                  <th className="text-left px-4 py-2.5 font-semibold">Momento</th>
                  <th className="text-left px-4 py-2.5 font-semibold">Motivo / escolha</th>
                  <th className="text-right px-4 py-2.5 font-semibold">Pessoas</th>
                  <th className="text-right px-4 py-2.5 font-semibold">Tentativas</th>
                </tr>
              </thead>
              <tbody>
                {diagnosticos.map((d, index) => (
                  <tr key={`${d.evento}:${d.codigo}:${d.campo ?? ''}:${index}`} className="border-t border-[#E7E2D8]">
                    <td className="px-4 py-2.5 font-medium text-slate-700">{rotuloDiagnostico(d.evento)}</td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {rotuloCodigo(d.codigo)}{d.campo ? ` · ${rotuloCampo(d.campo)}` : ''}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{d.pessoas}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{d.eventos}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

const TITULOS_ETAPA: Record<string, string> = {
  page_view: 'Visita',
  view_item: 'Produto visto',
  add_to_cart: 'Sacola',
  begin_checkout: 'Checkout',
  add_payment_info: 'Pagamento',
  purchase: 'Compra confirmada',
};

function formatarPct(valor: number | null): string {
  if (valor === null) return '—';
  return `${valor.toFixed(valor < 10 ? 1 : 0).replace('.', ',')}%`;
}

function RelatorioJornada({
  jornada,
  problemas,
  interacoes,
  resumo,
}: {
  jornada: LinhaJornada[];
  problemas: ProblemaJornada[];
  interacoes: InteracaoJornada[];
  resumo: ResumoJornada;
}) {
  const maior = resumo.maiorPerda;

  return (
    <div className="space-y-3">
      {maior && (
        <div className="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs font-bold uppercase tracking-wide text-amber-800">Maior perda da jornada</p>
            <p className="mt-0.5 font-semibold text-amber-950">
              {TITULOS_ETAPA[maior.evento] ?? maior.evento}: {maior.abandonaram} pessoa{maior.abandonaram === 1 ? '' : 's'} não avançaram
            </p>
            <p className="text-xs text-amber-800">
              {resumo.amostraPequena
                ? 'Amostra pequena: use como indício, não como conclusão.'
                : `Base de ${maior.chegaram} pessoas nesta etapa.`}
            </p>
          </div>
          <div className="text-3xl font-black tabular-nums text-amber-900">{formatarPct(maior.taxaPerda)}</div>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-[#E7E2D8] bg-white">
        <div className="border-b border-[#E7E2D8] px-4 py-3">
          <h2 className="font-semibold text-slate-800">Onde a compra parou</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Cada sessão aparece uma única vez na etapa mais avançada que alcançou.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-[#FBF6E6] text-slate-600">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">Etapa</th>
                <th className="px-4 py-2.5 text-right font-semibold">Chegaram</th>
                <th className="px-4 py-2.5 text-right font-semibold">Avançaram</th>
                <th className="px-4 py-2.5 text-right font-semibold">Pararam aqui</th>
                <th className="px-4 py-2.5 text-right font-semibold">Perda</th>
              </tr>
            </thead>
            <tbody>
              {jornada.map((linha) => (
                <tr key={linha.evento} className="border-t border-[#E7E2D8]">
                  <td className="px-4 py-2.5 font-medium text-slate-700">{TITULOS_ETAPA[linha.evento] ?? linha.evento}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{linha.chegaram}</td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-[#2E7D46]">{linha.avancaram ?? '—'}</td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-800">{linha.evento === 'purchase' ? '—' : linha.abandonaram}</td>
                  <td className="px-4 py-2.5 text-right font-bold tabular-nums text-amber-800">{formatarPct(linha.taxaPerda)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {(problemas.length > 0 || resumo.pixPendente > 0) && (
        <div className="overflow-hidden rounded-xl border border-rose-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-100 bg-rose-50 px-4 py-3">
            <div>
              <h2 className="font-semibold text-rose-950">Problemas confirmados</h2>
              <p className="text-xs text-rose-800">Falhas reais, separadas das escolhas normais de produto.</p>
            </div>
            <div className="text-xs text-rose-900">
              <strong>{resumo.sessoesComProblema}</strong> sessões com problema ·{' '}
              <strong className="text-[#2E7D46]">{resumo.sessoesRecuperadas}</strong> recuperadas
            </div>
          </div>
          {resumo.pixPendente > 0 && (
            <div className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm">
              <span className="font-medium text-amber-950">Pix criado, ainda sem compra confirmada no período</span>
              <strong className="tabular-nums text-amber-900">{resumo.pixPendente}</strong>
            </div>
          )}
          {problemas.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Problema</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Motivo</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Pessoas</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Ocorrências</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Recuperadas</th>
                  </tr>
                </thead>
                <tbody>
                  {problemas.map((linha, index) => (
                    <tr key={`${linha.evento}:${linha.codigo}:${linha.campo ?? ''}:${index}`} className="border-t border-[#E7E2D8]">
                      <td className="px-4 py-2.5 font-medium text-slate-700">{rotuloDiagnostico(linha.evento)}</td>
                      <td className="px-4 py-2.5 text-slate-600">{rotuloCodigo(linha.codigo)}{linha.campo ? ` · ${rotuloCampo(linha.campo)}` : ''}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{linha.pessoas}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{linha.ocorrencias}</td>
                      <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-[#2E7D46]">{linha.recuperadas}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {interacoes.length > 0 && (
        <details className="overflow-hidden rounded-xl border border-[#E7E2D8] bg-white">
          <summary className="cursor-pointer px-4 py-3 font-semibold text-slate-700 hover:bg-[#FBF6E6]">
            O que as clientes compararam
            <span className="ml-2 text-xs font-normal text-slate-500">cores, tamanhos, frete e pagamento — não são erros</span>
          </summary>
          <div className="border-t border-[#E7E2D8]">
            <p className="px-4 py-2 text-xs text-slate-500">
              A mesma pessoa pode comparar várias opções; por isso as linhas abaixo não devem ser somadas.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-[#FBF6E6] text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Interação</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Escolha</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Pessoas</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Interações</th>
                  </tr>
                </thead>
                <tbody>
                  {interacoes.map((linha, index) => (
                    <tr key={`${linha.evento}:${linha.codigo}:${index}`} className="border-t border-[#E7E2D8]">
                      <td className="px-4 py-2.5 font-medium text-slate-700">{rotuloDiagnostico(linha.evento)}</td>
                      <td className="px-4 py-2.5 text-slate-600">{rotuloCodigo(linha.codigo)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{linha.pessoas}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{linha.interacoes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}

/* ═══════════ O MAPA DO TRÁFEGO DE LOJAS (dono, 16/08) ═══════════
 *
 * "pessoas que entraram pelo /lojas não contam no funil de ecomm, pois elas
 * andam pelo site mas acabam sem comprar — mas crie um mapa disso mostrando
 * que tipo de conversão este tráfego nos traz."
 *
 * Sair do funil não é sumir. Esta gente converte em CONTATO com a loja, e o
 * quadro põe as duas leituras lado a lado: o que ela veio fazer (falar com a
 * unidade) e o que ela acabou fazendo no site mesmo assim — porque uma parte
 * compra, e essa venda não pode ficar sem dono.
 */
function TrafegoDeLojas({ dados, gastoParado }: { dados: TrafegoLojas; gastoParado?: EspelhoParado }) {
  const { pessoas, contataram, contatos, navegaram, valorComprado, porUnidade, porCampanha } = dados;
  if (!pessoas) return null;
  const paradoDesde = gastoParado?.desde
    ? ` desde ${new Date(gastoParado.desde).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })}`
    : '';

  const pct = (n: number) => (pessoas > 0 ? Math.round((n / pessoas) * 100) : 0);
  const blocos = [
    // Desde 19/08 entra aqui também quem veio de anúncio marcado como "de
    // lojas", mesmo caindo na home — a porta mudou, a intenção não.
    { titulo: 'Chegaram', valor: pessoas, sub: 'pela /lojas ou por anúncio de lojas · fora do funil' },
    { titulo: 'Falaram com a loja', valor: contataram, sub: `${pct(contataram)}% de quem chegou` },
    { titulo: 'Olharam peça', valor: navegaram.viramPeca, sub: `${pct(navegaram.viramPeca)}% passearam no catálogo` },
    { titulo: 'Compraram no site', valor: navegaram.compraram, sub: valorComprado > 0 ? brl(valorComprado) : 'mesmo sem ser o objetivo' },
  ];

  return (
    <div className="space-y-2">
      <h2 className="text-sm font-bold uppercase tracking-wide text-slate-500">
        Tráfego de lojas — o que ele converte
      </h2>

      <div className="bg-white border border-[#E7E2D8] rounded-xl overflow-hidden">
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-y lg:divide-y-0 divide-[#E7E2D8]">
          {blocos.map((b) => (
            <div key={b.titulo} className="px-4 py-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{b.titulo}</p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-800">{b.valor}</p>
              <p className="text-xs text-slate-500">{b.sub}</p>
            </div>
          ))}
        </div>

        <div className="border-t border-[#E7E2D8] px-4 py-3 text-sm text-slate-600">
          <span className="font-semibold text-slate-700">Como falaram: </span>
          WhatsApp {contatos.whatsapp} · Como chegar {contatos.comoChegar} · Telefone {contatos.telefone} · Instagram {contatos.instagram}
          <span className="ml-2 text-slate-400">
            (sacola {navegaram.sacola} · checkout {navegaram.checkout})
          </span>
        </div>
      </div>

      <div className="grid gap-2 lg:grid-cols-2">
        <div className="bg-white border border-[#E7E2D8] rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E7E2D8]">
            <h3 className="font-semibold text-slate-800 text-sm">Qual unidade recebeu o contato</h3>
          </div>
          {porUnidade.length === 0 ? (
            <p className="px-4 py-3 text-sm text-slate-500">
              Ninguém clicou pra falar com loja nesse período.
            </p>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {porUnidade.map((u) => (
                  <tr key={u.loja} className="border-t border-[#E7E2D8] first:border-t-0">
                    <td className="px-4 py-2 text-slate-700">{u.loja}</td>
                    <td className="px-4 py-2 text-right font-bold tabular-nums text-slate-800">{u.contatos}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="bg-white border border-[#E7E2D8] rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E7E2D8]">
            <h3 className="font-semibold text-slate-800 text-sm">De qual anúncio vieram — e quanto custou</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Vem do UTM do link. Sessão antes de 16/08 — ou visita orgânica — aparece como “sem campanha”.
              O custo é do espelho de gasto e casa pelo <strong>id</strong> da campanha; “—” quer dizer que
              não se sabe, nunca que foi de graça.
            </p>
            {gastoParado && (
              // O custo desta tabela vem da conta de anúncio das LOJAS. Parada,
              // o custo fica velho ou "—" — e sem este aviso pareceria que os
              // anúncios de loja pararam de gastar.
              <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5 mt-2">
                Custo dos anúncios de loja PARADO{paradoDesde} — {gastoParado.motivo}. O que aparece
                abaixo não inclui o gasto recente do Meta das lojas. O ROAS do site não é afetado.
              </p>
            )}
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-4 py-1.5 text-left font-semibold">Campanha</th>
                <th className="px-4 py-1.5 text-right font-semibold">Chegaram</th>
                <th className="px-4 py-1.5 text-right font-semibold">Falaram</th>
                <th className="px-4 py-1.5 text-right font-semibold">Custo</th>
                <th className="px-4 py-1.5 text-right font-semibold">Por contato</th>
              </tr>
            </thead>
            <tbody>
              {porCampanha.map((c) => {
                // Custo por CONTATO, não por visita: o que a loja ganha é a
                // conversa, e é esse número que decide se o anúncio continua.
                const porContato =
                  c.gasto != null && c.contataram > 0 ? c.gasto / c.contataram : null;
                return (
                  <tr key={`${c.campanha}:${c.canal ?? ''}`} className="border-t border-[#E7E2D8] first:border-t-0">
                    <td className="px-4 py-2 text-slate-700">
                      {c.campanha}
                      {c.canal && <span className="text-slate-400"> · {c.canal}</span>}
                    </td>
                    <td className="px-4 py-2 text-right font-bold tabular-nums text-slate-800">{c.pessoas}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-slate-700">{c.contataram}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-slate-700">
                      {c.gasto != null ? brl(c.gasto) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums font-semibold text-slate-800">
                      {porContato != null ? brl(porContato) : <span className="text-slate-300">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/* ═══════════ ANÚNCIOS DE LOJAS — a lista que tira campanha do funil ═══════════
 *
 * Dono, 19/08/2026: a campanha "Tráfego Home / Nossas Lojas" passou a cair na
 * HOME em vez da /lojas, e de um dia pro outro ~700 sessões/dia desse público
 * (que vem procurar loja física, não comprar online) entraram no funil do
 * site: conversão "caiu" pra 0,3%. O corte por página de entrada não alcança
 * mais essa gente — o corte por ANÚNCIO alcança.
 *
 * Marcar uma campanha aqui = a sessão dela vira tráfego de lojas entre por
 * onde entrar: sai do funil/jornada e entra no quadro acima. A lista é do
 * dono, salva no servidor (vale pra todo mundo que abrir a tela).
 */
function AnunciosDeLojas({
  marcadas,
  opcoes,
  salvando,
  onSalvar,
}: {
  marcadas: string[];
  opcoes: OpcaoSegmento[];
  salvando: boolean;
  onSalvar: (campanhas: string[]) => void;
}) {
  const [escolha, setEscolha] = useState('');

  // Candidatas: campanhas PAGAS do período, com o tamanho delas, menos as já
  // marcadas. Só pagas porque "anúncio de lojas" é anúncio — orgânico e
  // direto não têm campanha pra marcar.
  const candidatas = (() => {
    const mapa = new Map<string, number>();
    for (const o of opcoes) {
      if (o.trafego !== 'pago' || !o.campanha || marcadas.includes(o.campanha)) continue;
      mapa.set(o.campanha, (mapa.get(o.campanha) ?? 0) + o.pessoas);
    }
    return Array.from(mapa.entries())
      .map(([campanha, pessoas]) => ({ campanha, pessoas }))
      .sort((a, b) => b.pessoas - a.pessoas || a.campanha.localeCompare(b.campanha));
  })();

  const marcar = () => {
    if (!escolha || marcadas.includes(escolha)) return;
    onSalvar([...marcadas, escolha]);
    setEscolha('');
  };

  return (
    <div className="bg-white border border-[#E7E2D8] rounded-xl p-4 space-y-3">
      <div>
        <h3 className="font-semibold text-slate-800 text-sm">Anúncios de lojas</h3>
        <p className="text-xs text-slate-500">
          Quem chega por um anúncio marcado aqui é tratado como tráfego de lojas
          <strong> mesmo caindo na home</strong>: sai do funil e da jornada do site e entra no
          quadro acima. Vale pra campanha que vende visita à loja física, não compra online.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {marcadas.length === 0 && (
          <span className="text-xs text-slate-400">Nenhum anúncio marcado — só a página /lojas separa esse público.</span>
        )}
        {marcadas.map((c) => (
          <span
            key={c}
            className="inline-flex items-center gap-1.5 pl-3 pr-1.5 py-1 rounded-full bg-[#FBF6E6] border border-[#E7D9A8] text-sm text-slate-800"
          >
            {rotuloCampanha(c)}
            <button
              type="button"
              onClick={() => onSalvar(marcadas.filter((m) => m !== c))}
              disabled={salvando}
              className="w-5 h-5 rounded-full hover:bg-[#E7D9A8] text-slate-600 disabled:opacity-50 leading-none"
              title="Deixar de tratar como anúncio de lojas"
              aria-label={`Desmarcar ${rotuloCampanha(c)}`}
            >
              ×
            </button>
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={escolha}
          onChange={(e) => setEscolha(e.target.value)}
          disabled={salvando}
          className="text-sm border border-[#E7E2D8] rounded-lg px-2 py-1.5 bg-white text-slate-700 max-w-full"
        >
          <option value="">— marcar uma campanha paga do período —</option>
          {candidatas.map((c) => (
            <option key={c.campanha} value={c.campanha}>
              {rotuloCampanha(c.campanha)} ({c.pessoas})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={marcar}
          disabled={salvando || !escolha}
          className="px-3 py-1.5 rounded-lg bg-[#D4AF37] hover:bg-[#B8912B] text-white text-sm font-semibold disabled:opacity-50"
        >
          {salvando ? 'Salvando…' : 'Marcar como anúncio de lojas'}
        </button>
        {candidatas.length === 0 && marcadas.length > 0 && (
          <span className="text-xs text-slate-400">Todas as campanhas pagas do período já estão marcadas.</span>
        )}
      </div>
      <p className="text-xs text-slate-400">
        A origem vale por 30 dias no navegador (último clique): quem clicou no anúncio de lojas e
        voltar direto continua neste quadro — inclusive se comprar. A venda não some, muda de quadro.
      </p>
    </div>
  );
}

/* ══════════════════ ANÁLISE DE CONVERSÃO (dono, 15/08) ══════════════════
 *
 * O funil já mostrava o % de cada etapa. Faltava a pergunta que vem logo
 * depois — "isso é bom ou é ruim?". Aqui cada etapa aparece ao lado da FAIXA
 * ESPERADA pra e-commerce de MODA FEMININA, com o veredito na cara.
 *
 * ⚠️ As faixas são REFERÊNCIA DE MERCADO (moda/vestuário, tráfego misto
 * mobile+desktop), não lei — servem pra dizer "olhe aqui primeiro", não pra
 * carimbar nota. Duas leituras honestas antes de agir:
 *
 *  1. AMOSTRA. Com 18 pessoas no pagamento, cada uma vale 5,5 pontos de
 *     percentual: a etapa pula de "ótimo" pra "péssimo" com 2 pessoas de
 *     diferença. Por isso a tela marca as etapas com base < 50 pessoas como
 *     indício, não veredito.
 *  2. O ALVO DE VERDADE é a NOSSA série histórica. A faixa de mercado é o
 *     mapa enquanto a nossa medição é nova (coleta desde 13/08).
 */

type FaixaEtapa = {
  de: string;               // evento denominador
  para: string;             // evento numerador
  titulo: string;
  /** Piso e teto da faixa de mercado (%) — moda/vestuário. */
  piso: number;
  teto: number;
  /** O que costuma explicar essa etapa quando ela está baixa. */
  causa: string;
};

const FAIXAS: FaixaEtapa[] = [
  {
    de: 'page_view', para: 'view_item', titulo: 'Entrou → abriu uma peça',
    piso: 40, teto: 65,
    causa: 'vitrine e busca: se a home/categoria não puxa pra ficha, o resto do funil nem começa',
  },
  {
    de: 'view_item', para: 'add_to_cart', titulo: 'Abriu a peça → botou na sacola',
    piso: 8, teto: 15,
    causa: 'foto, tamanho disponível, preço e frete na ficha — é aqui que a régua de tamanho pesa',
  },
  {
    de: 'add_to_cart', para: 'begin_checkout', titulo: 'Sacola → começou o checkout',
    piso: 45, teto: 65,
    causa: 'susto de frete/prazo e sacola sem urgência',
  },
  {
    de: 'begin_checkout', para: 'add_payment_info', titulo: 'Checkout → escolheu pagamento',
    piso: 55, teto: 75,
    causa: 'formulário longo, CEP/entrega travando, cupom que não aceita',
  },
  {
    de: 'add_payment_info', para: 'purchase', titulo: 'Pagamento → compra confirmada',
    piso: 50, teto: 75,
    causa: 'cartão recusado, PIX que expira sem pagar, erro no gateway',
  },
];

/** Conversão da loja inteira: visita → compra. Moda feminina fica em ~1–2,5%. */
const FAIXA_GERAL = { piso: 1.0, teto: 2.5 };

type Veredito = 'acima' | 'dentro' | 'abaixo' | 'critico' | 'sem-dado';

function julgar(taxa: number | null, piso: number, teto: number): Veredito {
  if (taxa === null) return 'sem-dado';
  if (taxa > teto) return 'acima';
  if (taxa >= piso) return 'dentro';
  // Menos da metade do piso não é "abaixo", é buraco — merece cor própria.
  return taxa >= piso / 2 ? 'abaixo' : 'critico';
}

const ESTILO_VEREDITO: Record<Veredito, { rotulo: string; classe: string; barra: string }> = {
  acima:     { rotulo: 'Acima do esperado', classe: 'bg-[#E8F3EC] text-[#1F5C33] border-[#CDE9D6]', barra: 'bg-[#2E7D46]' },
  dentro:    { rotulo: 'Dentro do esperado', classe: 'bg-[#E8F3EC] text-[#1F5C33] border-[#CDE9D6]', barra: 'bg-[#2E7D46]' },
  abaixo:    { rotulo: 'Abaixo do esperado', classe: 'bg-amber-50 text-amber-900 border-amber-300', barra: 'bg-amber-500' },
  critico:   { rotulo: 'Muito abaixo', classe: 'bg-rose-50 text-rose-900 border-rose-300', barra: 'bg-rose-600' },
  'sem-dado': { rotulo: 'Sem dado', classe: 'bg-slate-100 text-slate-500 border-slate-200', barra: 'bg-slate-300' },
};

/** 69 → "69%" · 1,23 → "1,2%". Decimal só quando ele diz alguma coisa. */
const pct = (n: number) =>
  `${(Number.isInteger(n) ? String(n) : n.toFixed(1)).replace('.', ',')}%`;

function AnaliseConversao({
  etapas,
  faturamento,
  valorCompras,
  aoFechar,
}: {
  etapas: Array<{ evento: string; titulo: string; pessoas: number }>;
  faturamento?: { pedidos: number; valor: number };
  valorCompras: number;
  aoFechar: () => void;
}) {
  const pessoasDe = (evento: string) =>
    etapas.find((e) => e.evento === evento)?.pessoas ?? 0;

  const visitas = pessoasDe('page_view');
  const compras = pessoasDe('purchase');

  const linhas = FAIXAS.map((f) => {
    const base = pessoasDe(f.de);
    const chegou = pessoasDe(f.para);
    const taxa = base > 0 ? (chegou / base) * 100 : null;
    return {
      ...f,
      base,
      chegou,
      taxa,
      veredito: julgar(taxa, f.piso, f.teto),
      // Base pequena = a etapa pula de ótima pra péssima com 2 pessoas.
      poucaBase: base > 0 && base < 50,
    };
  });

  const taxaGeral = visitas > 0 ? (compras / visitas) * 100 : null;
  const vereditoGeral = julgar(taxaGeral, FAIXA_GERAL.piso, FAIXA_GERAL.teto);

  /**
   * MAIOR VAZAMENTO — a etapa que mais perde gente em relação ao PISO da
   * faixa. Compara em PESSOAS, não em pontos percentuais: 10 pontos abaixo em
   * cima de 400 pessoas dói muito mais que 10 pontos em cima de 18.
   */
  const comPerda = linhas
    .filter((l) => l.taxa !== null && (l.veredito === 'abaixo' || l.veredito === 'critico'))
    .map((l) => ({ ...l, perdidas: Math.round(l.base * (l.piso / 100) - l.chegou) }))
    .filter((l) => l.perdidas > 0)
    .sort((a, b) => b.perdidas - a.perdidas);
  const gargalo = comPerda[0] ?? null;

  /**
   * Quanto essas pessoas valeriam: leva as recuperadas pelo resto do funil
   * usando as NOSSAS taxas de hoje (não as de mercado — seria empilhar
   * otimismo em cima de otimismo) e multiplica pelo ticket médio real.
   */
  const ticket = faturamento && faturamento.pedidos > 0
    ? faturamento.valor / faturamento.pedidos
    : compras > 0 ? valorCompras / compras : 0;

  let comprasExtra = 0;
  if (gargalo) {
    const iGargalo = linhas.findIndex((l) => l.para === gargalo.para);
    const restante = linhas.slice(iGargalo + 1);
    comprasExtra = restante.reduce(
      (acc, l) => acc * (l.taxa !== null ? l.taxa / 100 : 0),
      gargalo.perdidas,
    );
  }
  const dinheiroExtra = comprasExtra * ticket;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4"
      onClick={aoFechar}
    >
      <div
        className="my-6 w-full max-w-3xl rounded-2xl bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-[#E7E2D8] px-5 py-4">
          <Gauge className="mt-0.5 h-5 w-5 text-[#B8912B]" />
          <div className="flex-1">
            <h2 className="text-lg font-bold text-slate-800">Análise de conversão</h2>
            <p className="text-sm text-slate-500">
              Cada etapa do período comparada com a faixa de e-commerce de moda feminina.
            </p>
          </div>
          <button onClick={aoFechar} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" title="Fechar">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-5 px-5 py-5">
          {/* VEREDITO GERAL */}
          <div className="rounded-xl border border-[#E7E2D8] bg-[#FAFAF7] p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Conversão da loja (visita → compra)
                </div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-4xl font-extrabold tabular-nums text-slate-800">
                    {taxaGeral === null ? '—' : pct(taxaGeral)}
                  </span>
                  <span className="text-sm text-slate-500 tabular-nums">
                    {compras} de {visitas} pessoas
                  </span>
                </div>
              </div>
              <span className={`rounded-full border px-3 py-1 text-sm font-bold ${ESTILO_VEREDITO[vereditoGeral].classe}`}>
                {ESTILO_VEREDITO[vereditoGeral].rotulo}
              </span>
            </div>
            <BarraFaixa
              taxa={taxaGeral} piso={FAIXA_GERAL.piso} teto={FAIXA_GERAL.teto}
              escala={4} veredito={vereditoGeral}
            />
            <p className="mt-2 text-xs text-slate-500">
              Esperado em moda feminina: <b>{pct(FAIXA_GERAL.piso)} a {pct(FAIXA_GERAL.teto)}</b> das visitas
              viram compra.
            </p>
          </div>

          {/* ETAPA POR ETAPA */}
          <div className="space-y-3">
            {linhas.map((l) => {
              const est = ESTILO_VEREDITO[l.veredito];
              return (
                <div key={l.para} className="rounded-xl border border-[#E7E2D8] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-slate-800">{l.titulo}</div>
                    <div className="flex items-center gap-2">
                      {l.poucaBase && (
                        <span
                          className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500"
                          title="Menos de 50 pessoas na base: 1 ou 2 clientes já viram o número de lado. Leia como indício."
                        >
                          amostra pequena
                        </span>
                      )}
                      <span className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${est.classe}`}>
                        {est.rotulo}
                      </span>
                    </div>
                  </div>

                  <div className="mt-1 flex items-baseline gap-3">
                    <span className="text-2xl font-bold tabular-nums text-slate-800">
                      {l.taxa === null ? '—' : pct(l.taxa)}
                    </span>
                    <span className="text-xs text-slate-500 tabular-nums">
                      {l.chegou} de {l.base}
                    </span>
                    <span className="ml-auto text-xs text-slate-500">
                      esperado <b className="text-slate-700">{l.piso}% a {l.teto}%</b>
                    </span>
                  </div>

                  <BarraFaixa taxa={l.taxa} piso={l.piso} teto={l.teto} escala={100} veredito={l.veredito} />

                  {(l.veredito === 'abaixo' || l.veredito === 'critico') && (
                    <p className="mt-2 text-xs text-slate-600">
                      <b>Onde costuma estar:</b> {l.causa}.
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {/* O QUE FAZER PRIMEIRO */}
          {gargalo ? (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
                <div className="text-sm text-amber-950">
                  <div className="font-bold">
                    Comece por: {gargalo.titulo.toLowerCase()}
                  </div>
                  <p className="mt-1 leading-snug">
                    Está em <b>{gargalo.taxa === null ? '—' : pct(gargalo.taxa)}</b> quando o piso do
                    segmento é <b>{gargalo.piso}%</b> — <b>{gargalo.perdidas} pessoas</b> a menos
                    passaram dessa etapa no período.
                    {comprasExtra >= 0.5 && (
                      <>
                        {' '}Só voltar ao piso, mantendo o resto do funil como está hoje, daria
                        aproximadamente <b>{Math.round(comprasExtra)} compra
                        {Math.round(comprasExtra) === 1 ? '' : 's'}</b>
                        {ticket > 0 && <> (~<b>{brl(dinheiroExtra)}</b>)</>}.
                      </>
                    )}
                  </p>
                  <p className="mt-1.5 leading-snug">{gargalo.causa}.</p>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-[#CDE9D6] bg-[#F3FAF5] p-4 text-sm text-[#1F5C33]">
              <b>Nenhuma etapa abaixo da faixa no período.</b> Quando todas passam, o ganho
              vem de trazer mais gente (tráfego), não de consertar o funil.
            </div>
          )}

          {/* METODOLOGIA — sem isso o número vira opinião */}
          <div className="rounded-xl bg-[#FAFAF7] p-4 text-xs leading-relaxed text-slate-500">
            <b className="text-slate-600">Como ler:</b> as faixas são referência de mercado pra
            moda/vestuário (tráfego misto celular + computador) e servem pra apontar onde olhar
            primeiro, não pra dar nota. O alvo que vale de verdade é a nossa própria série
            histórica — a coleta começou em 13/08/2026, então ainda é curta. Etapa marcada como
            <b> amostra pequena</b> tem menos de 50 pessoas na base: 1 ou 2 clientes já mudam o
            veredito. O dinheiro estimado usa o ticket médio real do período
            {ticket > 0 ? ` (${brl(ticket)})` : ''} e as nossas taxas atuais nas etapas seguintes.
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A régua: trilho 0→escala, faixa esperada pintada e o nosso número como
 * marcador. É o que faz "dentro/fora" ser visto antes de ser lido.
 */
function BarraFaixa({
  taxa, piso, teto, escala, veredito,
}: { taxa: number | null; piso: number; teto: number; escala: number; veredito: Veredito }) {
  const posicao = (v: number) => `${Math.min(100, Math.max(0, (v / escala) * 100))}%`;
  return (
    <div className="mt-2.5">
      <div className="relative h-3 w-full rounded-full bg-slate-100">
        {/* faixa esperada */}
        <div
          className="absolute top-0 h-3 rounded-full bg-[#CDE9D6]"
          style={{ left: posicao(piso), width: `calc(${posicao(teto)} - ${posicao(piso)})` }}
          title={`Faixa esperada: ${piso}% a ${teto}%`}
        />
        {/* nosso número */}
        {taxa !== null && (
          <div
            className={`absolute -top-0.5 h-4 w-1.5 rounded-full ring-2 ring-white ${ESTILO_VEREDITO[veredito].barra}`}
            style={{ left: posicao(taxa) }}
            title={`Nós: ${pct(taxa)}`}
          />
        )}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-slate-400">
        <span>0%</span>
        <span>faixa esperada {pct(piso)} a {pct(teto)}</span>
        <span>{pct(escala)}</span>
      </div>
    </div>
  );
}

const ROTULOS_EVENTO: Record<string, string> = {
  color_switch: 'Escolha de cor',
  size_switch: 'Escolha de tamanho',
  add_to_cart_blocked: 'Sacola bloqueada',
  size_sheet_closed: 'Folha de tamanhos fechada sem escolher',
  size_unavailable_click: 'Toque em tamanho esgotado',
  add_shipping_info: 'Frete escolhido',
  add_payment_info: 'Pagamento escolhido',
  checkout_submission: 'Tentativa de pagamento',
  checkout_error: 'Falha ao finalizar',
  checkout_validation_error: 'Campo inválido',
  pix_created: 'PIX criado',
  payment_method_selected: 'Meio de pagamento escolhido',
  pix_copied: 'Código PIX copiado',
  pix_expired: 'PIX expirado',
  card_declined: 'Cartão recusado',
  payment_retry: 'Nova tentativa de pagamento',
  checkout_recovered: 'Checkout recuperado',
};

const ROTULOS_CODIGO: Record<string, string> = {
  size_missing: 'Tamanho não escolhido',
  color_missing: 'Cor não escolhida',
  sold_out: 'Produto esgotado',
  // Como a folha de tamanhos foi fechada (evento `size_sheet_closed`).
  backdrop: 'Tocou fora da folha',
  close_button: 'Fechou no X',
  escape: 'Fechou pela tecla Esc',
  size_guide: 'Foi ver a tabela de medidas',
  left_page: 'Saiu da página com a folha aberta',
  card_declined: 'Cartão não aprovado',
  catalog_unavailable: 'Produto, estoque ou preço alterado',
  coupon_invalid: 'Cupom não aceito',
  shipping_invalid: 'Entrega não confirmada',
  validation_error: 'Dados do pedido incompletos',
  rate_limited: 'Tentativas demais em pouco tempo',
  payment_unavailable: 'Pagamento indisponível',
  internal_error: 'Erro interno',
  api_rejected: 'Motivo não detalhado (dado antigo)',
  invalid_response: 'Resposta inválida do servidor',
  network_error: 'Falha de conexão',
  identification: 'Identificação',
  shipping: 'Entrega',
  pix: 'PIX',
  card: 'Cartão',
};

function rotuloDiagnostico(evento: string): string {
  return ROTULOS_EVENTO[evento] ?? evento;
}

function rotuloCodigo(codigo: string): string {
  return ROTULOS_CODIGO[codigo] ?? codigo;
}

const ROTULOS_CAMPO: Record<string, string> = {
  name: 'nome', email: 'e-mail', cpf: 'CPF', phone: 'celular',
  street: 'rua', number: 'número', neighborhood: 'bairro', city: 'cidade', uf: 'UF',
  shipping_method: 'forma de entrega',
  card_number: 'número do cartão', holder: 'nome no cartão', expiry: 'validade', cvv: 'CVV',
  // Campos que o SERVIDOR reprova no envio do pedido (o site passou a mandar
  // o nome do campo junto do erro em 15/08). Antes disto, "Dados do pedido
  // incompletos" não dizia qual dado.
  complement: 'complemento', cep: 'CEP',
  endereco_ausente: 'endereço não veio', shippingQuoteId: 'frete escolhido',
  paymentMethod: 'forma de pagamento', installments: 'parcelas', cardToken: 'token do cartão',
  couponCode: 'cupom', total: 'total do pedido', corpo_ilegivel: 'pedido ilegível',
  item_size: 'tamanho da peça', item_image_src: 'foto da peça', item_unitPrice: 'preço da peça',
  item_name: 'nome da peça', item_quantity: 'quantidade', item_color: 'cor da peça',
  backend_validacao: 'recusado na validação do backend',
  // A CAUSA EXATA da recusa do carrinho (22/08). "Produto, estoque ou preço
  // alterado" é uma FAMÍLIA de sete recusas do guard, e mostrar as sete na
  // mesma linha escondeu por meses uma cliente de anúncio pago tentando o PIX
  // 11 vezes contra estoque preso em reserva de pedido parado.
  sacola_vazia: 'sacola chegou vazia',
  catalogo_fora: 'catálogo fora do ar',
  sku_inexistente: 'peça não existe mais no catálogo',
  despublicada: 'peça saiu do site durante a compra',
  sem_cor: 'a cor sumiu do catálogo',
  sem_tamanho: 'o tamanho sumiu do catálogo',
  preco_zerado: 'preço zerado no cadastro',
  esgotou: 'esgotou (ou preso em reserva de pedido parado)',
  estoque_insuficiente: 'estoque menor que a quantidade pedida',
  preco_subiu: 'preço subiu entre a sacola e o pagamento',
  total_acima: 'nossa conta passou do total que a cliente viu',
};

function rotuloCampo(campo: string): string {
  // A causa do carrinho vem com a REF colada ("esgotou · BMM-100", 22/08):
  // traduz a causa e mantém a peça, que é o que faz alguém ir olhar a peça.
  const [causa, ...resto] = campo.split(' · ');
  const traduzida = ROTULOS_CAMPO[causa] ?? causa;
  return resto.length ? `${traduzida} · ${resto.join(' · ')}` : traduzida;
}
