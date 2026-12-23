'use client';
import { overlayClose } from '@/lib/overlayClose';

/**
 * /retaguarda/produtos-vendidos
 *
 * Relatório de produtos vendidos + trocas. Layout inspirado na tela "Vendas"
 * do WinCred (LURDS ORDER ONE), com filtros e tabela.
 *
 * Trocas/devoluções aparecem em VERMELHO com valor NEGATIVO pra conciliação.
 */

import { useEffect, useState, useCallback, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowLeft, Search, Loader2, Filter, Download, Calendar,
  Store as StoreIcon, AlertCircle, CheckCircle2, ShoppingCart, TrendingDown, Wallet,
} from 'lucide-react';
import { api } from '@/lib/api';
import { ehLojaCanal } from '@/lib/loja-canal';

interface PaymentBreakdown {
  method: string;
  valor: number;
  bandeira?: string | null;
}

interface Linha {
  tipo: 'venda' | 'devolucao';
  saleNumber: string | null;
  saleId: string;
  itemId: string | null;
  data: string;
  hora: string;
  sku: string;
  ref: string | null;
  cor: string | null;
  tamanho: string | null;
  descricao: string;
  qty: number;
  precoUnit: number;
  total: number;
  storeCode: string;
  storeName: string;
  sellerName: string | null;
  sellerOverride?: boolean;
  customerName: string | null;
  customerCpf: string | null;
  paymentMethod: string | null;
  paymentsBreakdown?: PaymentBreakdown[];
  saleTotal?: number;
}

interface ReportResponse {
  linhas: Linha[];
  totais: {
    vendasQtd: number;
    vendasValor: number;
    devolucoesQtd: number;
    devolucoesValor: number;
    liquidoQtd: number;
    liquidoValor: number;
  };
  conciliacao?: {
    // V3 — correto
    totalVendasReais?: number;
    totalSubtotal?: number;
    totalDescontosAplicados?: number;
    recebidoEmDinheiro?: number;
    recebidoComVale?: number;
    diferencaV3?: number;
    okV3?: boolean;
    // V2 mantido
    totalVendidoLiquido: number;
    totalRecebido: number;
    diferenca: number;
    ok: boolean;
    porModalidade: {
      dinheiro: number;
      pix: number;
      credito: number;
      debito: number;
      crediario: number;
      vale_troca: number;
      outros: number;
    };
    devolucoesDiagnostico?: Array<{
      returnId: string;
      originalSaleId: string | null;
      originalSaleDate: string | null;
      originalSaleInPeriod: boolean;
      modo: string;
      valor: number;
      data: string;
      customerName: string | null;
    }>;
    devolucoesDeVendaDoPeriodo?: number;
    devolucoesDeVendaAntiga?: number;
    outrosDetalhe?: Array<{ method: string; valor: number; saleId: string }>;
    vendasComDivergencia?: Array<{
      saleId: string;
      saleNumber: string;
      subtotal?: number;
      desconto?: number;
      total: number;
      somaPagamentos: number;
      diferenca: number;
    }>;
    totalProdutosVendidos?: number;
  };
  filtros: any;
}

interface StoreOption { id: string; code: string; name: string; }
interface Me { role: string; storeCode?: string | null; storeName?: string | null; }

const brl = (n: number) =>
  Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function ymd(d: Date) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function fmtDate(iso: string) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleDateString('pt-BR'); } catch { return iso; }
}

// Wrapper com Suspense — useSearchParams() exige isso no Next.js 14
// pra evitar erro de prerender estatico no build.
export default function ProdutosVendidosPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-slate-400"><Loader2 className="w-6 h-6 animate-spin mr-2" /> Carregando...</div>}>
      <ProdutosVendidosContent />
    </Suspense>
  );
}

function ProdutosVendidosContent() {
  const hoje = new Date();
  const [me, setMe] = useState<Me | null>(null);
  const [stores, setStores] = useState<StoreOption[]>([]);

  // Filtros
  // Pre-fill via query params (?storeCode=&from=&to=) quando vem do super-painel
  const searchParams = useSearchParams();
  const initFrom = searchParams?.get('from') || ymd(hoje);
  const initTo = searchParams?.get('to') || ymd(hoje);
  const initStore = searchParams?.get('storeCode') || '';
  const [from, setFrom] = useState(initFrom);
  const [to, setTo] = useState(initTo);
  const [storeCode, setStoreCode] = useState(initStore);
  const [sellerName, setSellerName] = useState('');
  const [sku, setSku] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [includeReturns, setIncludeReturns] = useState(true);

  const [data, setData] = useState<ReportResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editSeller, setEditSeller] = useState<{ itemId: string; saleId: string; currentName: string; produtoHint: string } | null>(null);
  // Gerar pedido online — o modal escolhe as PEÇAS que viajam (16/11) e, se a
  // venda fechou sem CEP/entrega, completa o endereço antes de rotear.
  const [gerarPedido, setGerarPedido] = useState<{
    saleId: string; saleLabel: string; sale: any; storeCode: string | null; precisaEndereco: boolean;
  } | null>(null);

  async function gerarPedidoOnline(saleId: string, saleLabel: string, storeCode?: string | null) {
    let sale: any = null;
    try { sale = await api<any>(`/pdv/sales/${saleId}`); } catch { /* segue sem — o backend valida */ }
    if (!sale) {
      // Sem a venda na mão não dá pra listar as peças: vai a venda inteira,
      // como sempre foi (o backend continua validando tudo).
      if (!confirm(
        `📦 GERAR PEDIDO ONLINE da venda #${saleLabel}?\n\n` +
        `Cria o pedido ON- na fila de roteamento (card pra loja separar) ` +
        `e devolve o estoque que baixou na loja ${storeCode || '-'}.\n` +
        `Use só pra venda online PAGA que não gerou pedido.`,
      )) return;
      await enviarGerarPedido(saleId, {});
      return;
    }
    const semCep = !String(sale?.customerCep || '').replace(/\D/g, '');
    const semEntrega = !sale?.entregaTipo;
    const precisaEndereco = (semCep || semEntrega) && String(sale?.entregaTipo || '') !== 'retirada';
    setGerarPedido({ saleId, saleLabel, sale, storeCode: storeCode || sale?.storeCode || null, precisaEndereco });
  }

  async function enviarGerarPedido(saleId: string, body: Record<string, any>) {
    try {
      const r = await api<any>(`/pdv/sales/${saleId}/gerar-pedido-online`, { method: 'POST', body: JSON.stringify(body) });
      alert(
        r?.jaExistia
          ? `Já existia: pedido ${r.wcOrderNumber} (${r.status})`
          : `✓ Pedido ${r?.wcOrderNumber} gerado` +
            (r?.autoAtendida ? ` — card já na loja ${r.storeName || ''}` : ' — na fila de roteamento da matriz') +
            (r?.estoqueDevolvido ? ` · ${r.estoqueDevolvido} item(ns) devolvido(s) ao estoque da loja vendedora` : '') +
            (r?.parcial
              ? `\n\nPedido PARCIAL: ${r.parcial.pecasNoPedido} de ${r.parcial.pecasDaVenda} peças — o resto ficou com a loja vendedora.`
              : ''),
      );
      setGerarPedido(null);
      return true;
    } catch (e: any) {
      alert(`Erro: ${e?.message || e}`);
      return false;
    }
  }

  // Quem edita/exclui aqui: matriz + papéis de franquia (15/07). O backend
  // escopa os dados e as ações da franquia às lojas FILIAL.
  const isMatrix = ['admin', 'operator', 'supervisor', 'master_franquia', 'franquias'].includes(me?.role || '');

  useEffect(() => {
    api<Me>('/auth/me').then(setMe).catch(() => {});
  }, []);

  useEffect(() => {
    if (!isMatrix) return;
    api<StoreOption[]>('/stores').then(s => setStores(Array.isArray(s) ? s : [])).catch(() => {});
  }, [isMatrix]);

  const buscar = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams();
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      if (storeCode) q.set('storeCode', storeCode);
      if (sellerName) q.set('sellerName', sellerName);
      if (sku) q.set('sku', sku);
      if (customerName) q.set('customerName', customerName);
      q.set('includeReturns', includeReturns ? 'true' : 'false');
      const r = await api<ReportResponse>(`/pdv/produtos-vendidos?${q.toString()}`);
      setData(r);
    } catch (e: any) {
      setError(e?.message || String(e));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [from, to, storeCode, sellerName, sku, customerName, includeReturns]);

  useEffect(() => { buscar(); /* eslint-disable-next-line */ }, []);

  function exportarCsv() {
    if (!data || data.linhas.length === 0) return;
    const headers = ['Tipo', 'Venda', 'Data', 'Hora', 'Loja', 'SKU', 'REF', 'Cor', 'Tam', 'Descrição', 'Qtd', 'Preço Unit', 'Total', 'Cliente', 'CPF', 'Vendedora', 'Pgto'];
    const rows = data.linhas.map(l => [
      l.tipo === 'venda' ? 'VENDA' : 'TROCA',
      l.saleNumber ?? '',
      fmtDate(l.data),
      l.hora,
      `${l.storeCode} ${l.storeName}`,
      l.sku,
      l.ref ?? '',
      l.cor ?? '',
      l.tamanho ?? '',
      (l.descricao ?? '').replace(/[\r\n;]/g, ' '),
      l.qty,
      l.precoUnit.toFixed(2).replace('.', ','),
      l.total.toFixed(2).replace('.', ','),
      l.customerName ?? '',
      l.customerCpf ?? '',
      l.sellerName ?? '',
      l.paymentMethod ?? '',
    ]);
    const csv = [headers, ...rows].map(r => r.map(c => `"${c}"`).join(';')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `produtos-vendidos_${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b sticky top-0 z-30">
        <div className="max-w-[1600px] mx-auto px-4 py-3 flex items-center gap-3">
          <Link href="/retaguarda" className="p-2 rounded-lg hover:bg-slate-100">
            <ArrowLeft className="w-5 h-5 text-slate-600" />
          </Link>
          <div className="w-10 h-10 rounded-xl bg-emerald-600 flex items-center justify-center">
            <ShoppingCart className="w-5 h-5 text-white" />
          </div>
          <div className="flex-1">
            <h1 className="text-lg font-black text-slate-800">Produtos Vendidos</h1>
            <p className="text-xs text-slate-500">Vendas + trocas/devoluções (vermelho = negativo)</p>
          </div>
          <button
            onClick={exportarCsv}
            disabled={!data || data.linhas.length === 0}
            className="flex items-center gap-2 px-3 py-2 border border-slate-300 hover:bg-slate-100 text-sm rounded-lg disabled:opacity-40"
          >
            <Download className="w-4 h-4" /> Exportar CSV
          </button>
        </div>
      </header>

      <main className="max-w-[1600px] mx-auto p-4 space-y-4">
        {/* Filtros */}
        <section className="bg-white border rounded-xl p-4">
          <div className="flex items-center gap-2 mb-3">
            <Filter className="w-4 h-4 text-slate-500" />
            <h2 className="text-sm font-bold text-slate-700">Filtros</h2>
            <label className="ml-auto flex items-center gap-2 text-xs cursor-pointer">
              <input type="checkbox" checked={includeReturns} onChange={e => setIncludeReturns(e.target.checked)} />
              <span>Incluir trocas/devoluções</span>
            </label>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
            <div>
              <label className="text-xs font-bold uppercase text-slate-600 block mb-1">
                <Calendar className="w-3 h-3 inline mr-1" /> De
              </label>
              <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="w-full border rounded px-2 py-2 text-sm" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase text-slate-600 block mb-1">Até</label>
              <input type="date" value={to} onChange={e => setTo(e.target.value)} className="w-full border rounded px-2 py-2 text-sm" />
            </div>

            {isMatrix && (
              <div className="col-span-2">
                <label className="text-xs font-bold uppercase text-slate-600 block mb-1">
                  <StoreIcon className="w-3 h-3 inline mr-1" /> Loja
                </label>
                <select value={storeCode} onChange={e => setStoreCode(e.target.value)} className="w-full border rounded px-2 py-2 text-sm">
                  <option value="">Todas as lojas</option>
                  {stores.map(s => <option key={s.id} value={s.code}>{s.code} — {s.name}</option>)}
                </select>
              </div>
            )}

            <div>
              <label className="text-xs font-bold uppercase text-slate-600 block mb-1">Vendedora</label>
              <input value={sellerName} onChange={e => setSellerName(e.target.value)} placeholder="ex: MARIA" className="w-full border rounded px-2 py-2 text-sm" />
            </div>

            <div>
              <label className="text-xs font-bold uppercase text-slate-600 block mb-1">SKU/REF/EAN</label>
              <input value={sku} onChange={e => setSku(e.target.value)} placeholder="ex: 5390342" className="w-full border rounded px-2 py-2 text-sm" />
            </div>

            <div className="col-span-2">
              <label className="text-xs font-bold uppercase text-slate-600 block mb-1">Cliente (nome)</label>
              <input value={customerName} onChange={e => setCustomerName(e.target.value)} placeholder="ex: ROSA MARIA" className="w-full border rounded px-2 py-2 text-sm" />
            </div>
          </div>

          <div className="mt-4 flex items-center gap-2">
            <button onClick={buscar} disabled={loading} className="bg-emerald-600 hover:bg-emerald-700 text-white px-5 py-2 rounded-lg font-bold text-sm flex items-center gap-2 disabled:opacity-50">
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              Consultar
            </button>
            {data && <span className="text-xs text-slate-500">{data.linhas.length} linha(s) carregada(s)</span>}
          </div>
        </section>

        {/* Stats */}
        {data && (
          <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4">
              <div className="text-xs font-bold uppercase text-emerald-700 mb-1 flex items-center gap-1">
                <ShoppingCart className="w-3 h-3" /> Vendas
              </div>
              <div className="text-2xl font-black tabular-nums text-emerald-700">{brl(data.totais.vendasValor)}</div>
              <div className="text-xs text-emerald-600 mt-0.5">{data.totais.vendasQtd} peças</div>
              {/* Split: quanto é venda real vs marcado (não conta como venda) */}
              {(() => {
                const c = data.conciliacao as any;
                const marcados = c?.totalMarcados || 0;
                const qtdMarc = c?.qtdMarcados || 0;
                if (marcados <= 0) return null;
                const vendasReais = (data.totais.vendasValor || 0) - marcados;
                const qtdReais = (data.totais.vendasQtd || 0) - qtdMarc;
                return (
                  <div className="mt-2 pt-2 border-t border-emerald-200 space-y-1">
                    <div className="flex justify-between items-center text-[11px]">
                      <span className="text-emerald-800 font-bold">Vendas reais:</span>
                      <span className="font-mono font-bold text-emerald-800">{brl(vendasReais)}</span>
                    </div>
                    <div className="text-[9px] text-emerald-600 -mt-0.5">{qtdReais} peças (sem marcado)</div>
                    <div className="flex justify-between items-center text-[11px] mt-1">
                      <span className="text-amber-700 font-bold">⚠ Marcados (provar):</span>
                      <span className="font-mono font-bold text-amber-700">{brl(marcados)}</span>
                    </div>
                    <div className="text-[9px] text-amber-600 -mt-0.5">{qtdMarc} {qtdMarc === 1 ? 'peça' : 'peças'} — não é venda</div>
                  </div>
                );
              })()}
            </div>
            <div className="bg-red-50 border border-red-200 rounded-xl p-4">
              <div className="text-xs font-bold uppercase text-red-700 mb-1 flex items-center gap-1">
                <TrendingDown className="w-3 h-3" /> Devoluções / Trocas
              </div>
              <div className="text-2xl font-black tabular-nums text-red-700">-{brl(data.totais.devolucoesValor)}</div>
              <div className="text-xs text-red-600 mt-0.5">{data.totais.devolucoesQtd} peças</div>
            </div>
            <div className="bg-slate-100 border border-slate-300 rounded-xl p-4">
              <div className="text-xs font-bold uppercase text-slate-700 mb-1 flex items-center gap-1">
                <Wallet className="w-3 h-3" /> Líquido
              </div>
              <div className="text-2xl font-black tabular-nums text-slate-900">{brl(data.totais.liquidoValor)}</div>
              <div className="text-xs text-slate-600 mt-0.5">{data.totais.liquidoQtd} peças</div>
            </div>
          </section>
        )}

        {/* Conciliação: produtos vendidos x modalidades de pagamento */}
        {data && data.conciliacao && (
          <section className={`rounded-xl border-2 p-4 ${data.conciliacao.ok ? 'bg-emerald-50 border-emerald-300' : 'bg-amber-50 border-amber-400'}`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-bold uppercase tracking-wider text-slate-700 flex items-center gap-2">
                {data.conciliacao.ok ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertCircle className="w-4 h-4 text-amber-600" />}
                Conciliação: vendas × pagamentos
              </h3>
              <span className={`text-xs font-bold px-2 py-1 rounded ${data.conciliacao.ok ? 'bg-emerald-200 text-emerald-800' : 'bg-amber-200 text-amber-900'}`}>
                {data.conciliacao.ok ? '✓ BATE' : '⚠ DIVERGÊNCIA'}
              </span>
            </div>
            {/* CONCILIACAO V4 — modelo final aprovado pelo CEO */}
            {(() => {
              const c = data.conciliacao as any;
              const vendido = c.vendidoLiquidoV4 ?? c.totalVendidoLiquido ?? 0;
              const recebido = c.recebidoV4 ?? c.totalRecebido ?? 0;
              const diff = c.diferencaV4 ?? c.diferenca ?? 0;
              const ok = c.okV4 ?? c.ok ?? false;
              const valeTroca = c.porModalidade?.vale_troca || 0;
              const totalVendas = c.totalVendasReais ?? 0;
              const totalMarcados = c.totalMarcados || 0;
              const qtdMarcados = c.qtdMarcados || 0;
              const descontos = c.totalDescontosAplicados || 0;
              const subtotalBruto = c.totalSubtotal || 0;
              return (
                <>
                  {/* CARDS PRINCIPAIS — Vendido vs Recebido */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
                    <div className="bg-white border-2 border-slate-300 rounded p-3">
                      <div className="text-[10px] text-slate-500 uppercase font-bold">VENDIDO LÍQUIDO</div>
                      <div className="font-mono font-black text-lg">{brl(vendido)}</div>
                      <div className="text-[9px] text-slate-500 mt-1 leading-tight">
                        {brl(totalVendas)} (vendas)<br />
                        − {brl(valeTroca)} (vale-troca aplicado)
                      </div>
                    </div>
                    <div className="bg-white border-2 border-emerald-300 rounded p-3">
                      <div className="text-[10px] text-slate-500 uppercase font-bold">RECEBIDO</div>
                      <div className="font-mono font-black text-lg text-emerald-700">{brl(recebido)}</div>
                      <div className="text-[9px] text-slate-500 mt-1 leading-tight">
                        dinheiro + pix + crédito<br />
                        + débito + crediário novo
                      </div>
                    </div>
                    <div className={`bg-white border-2 rounded p-3 ${ok ? 'border-emerald-400' : 'border-amber-400'}`}>
                      <div className="text-[10px] text-slate-500 uppercase font-bold">DIFERENÇA</div>
                      <div className={`font-mono font-black text-lg ${ok ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {brl(diff)}
                      </div>
                      <div className="text-[9px] text-slate-500 mt-1 leading-tight">
                        {ok ? '✓ Conciliação fechada' : '⚠ Investigar divergência'}
                      </div>
                    </div>
                  </div>

                  {/* INFO SECUNDÁRIA — coisas que NÃO entram na conta */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-3 text-[11px]">
                    <div className="bg-slate-50 border border-slate-200 rounded p-2">
                      <span className="text-slate-500 font-bold uppercase text-[9px] block">Subtotal (peças)</span>
                      <span className="font-mono font-bold">{brl(subtotalBruto)}</span>
                    </div>
                    <div className="bg-slate-50 border border-slate-200 rounded p-2">
                      <span className="text-slate-500 font-bold uppercase text-[9px] block">Descontos dados</span>
                      <span className="font-mono font-bold text-rose-600">−{brl(descontos)}</span>
                    </div>
                    <div className="bg-amber-50 border border-amber-300 rounded p-2" title="Peças que cliente levou pra provar — não conta como venda">
                      <span className="text-amber-700 font-bold uppercase text-[9px] block">Marcados (provar)</span>
                      <span className="font-mono font-bold text-amber-800">{brl(totalMarcados)}</span>
                      {qtdMarcados > 0 && <span className="text-[9px] text-amber-600 block">{qtdMarcados} peça(s)</span>}
                    </div>
                    <div className="bg-slate-50 border border-slate-200 rounded p-2">
                      <span className="text-slate-500 font-bold uppercase text-[9px] block">Devoluções no período</span>
                      <span className="font-mono font-bold text-rose-600">−{brl(data.totais.devolucoesValor)}</span>
                    </div>
                  </div>
                </>
              );
            })()}
            <div className="grid grid-cols-3 md:grid-cols-6 gap-2 text-xs">
              <ModBox label="Dinheiro" valor={data.conciliacao.porModalidade.dinheiro} cor="emerald" />
              <ModBox label="PIX" valor={data.conciliacao.porModalidade.pix} cor="cyan" />
              <ModBox label="Crédito" valor={data.conciliacao.porModalidade.credito} cor="blue" />
              <ModBox label="Débito" valor={data.conciliacao.porModalidade.debito} cor="indigo" />
              <ModBox label="Crediário" valor={data.conciliacao.porModalidade.crediario} cor="rose" />
              <ModBox label="Vale-troca" valor={data.conciliacao.porModalidade.vale_troca || 0} cor="slate" />
            </div>

            {/* DIAGNOSTICO: devoluções do dia — separar venda do período vs venda antiga */}
            {data.conciliacao.devolucoesDiagnostico && data.conciliacao.devolucoesDiagnostico.length > 0 && (
              <div className="mt-3 bg-slate-50 border-2 border-slate-300 rounded-lg p-3">
                <div className="text-xs font-bold text-slate-800 mb-2 flex items-center gap-1">
                  <TrendingDown className="w-4 h-4" /> DEVOLUÇÕES DO PERÍODO ({data.conciliacao.devolucoesDiagnostico.length}) — ORIGEM
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] mb-2">
                  <div className="bg-amber-50 border border-amber-300 rounded p-1.5">
                    <span className="text-[9px] font-bold uppercase text-amber-800 block">De venda DO PERÍODO</span>
                    <span className="font-mono font-bold text-amber-900">{brl(data.conciliacao.devolucoesDeVendaDoPeriodo || 0)}</span>
                    <span className="text-[9px] text-amber-700 block">desconta de vendido líquido ✓</span>
                  </div>
                  <div className="bg-rose-50 border border-rose-300 rounded p-1.5">
                    <span className="text-[9px] font-bold uppercase text-rose-800 block">De venda ANTIGA</span>
                    <span className="font-mono font-bold text-rose-900">{brl(data.conciliacao.devolucoesDeVendaAntiga || 0)}</span>
                    <span className="text-[9px] text-rose-700 block">sangria pura — não desconta vendido</span>
                  </div>
                </div>
                <div className="max-h-40 overflow-y-auto bg-white rounded p-2 text-[11px] space-y-0.5">
                  {data.conciliacao.devolucoesDiagnostico.map((d) => {
                    const dataOrig = d.originalSaleDate
                      ? new Date(d.originalSaleDate).toLocaleDateString('pt-BR')
                      : '—';
                    return (
                      <div key={d.returnId} className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 border-b border-slate-100 last:border-0 py-0.5 ${d.originalSaleInPeriod ? 'bg-amber-50' : 'bg-rose-50'}`}>
                        <span className="font-mono text-[10px]">{d.returnId.slice(0, 8)}</span>
                        <span className="font-bold uppercase text-[10px]">{d.modo}</span>
                        <span className="font-mono font-bold">{brl(d.valor)}</span>
                        <span className="text-[10px]">venda orig: <b>{dataOrig}</b></span>
                        <span className={`text-[9px] font-bold ${d.originalSaleInPeriod ? 'text-amber-700' : 'text-rose-700'}`}>
                          {d.originalSaleInPeriod ? '✓ no período' : '⚠ fora do período'}
                        </span>
                        <span className="text-[10px] truncate">{d.customerName || '—'}</span>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-2 text-[10px] text-slate-600 leading-tight">
                  💡 Devoluções de venda <b>antiga</b> só viram sangria — não devem reduzir o vendido líquido de hoje.
                  Se a "Diferença" da conciliação bate com esse valor, é só ajustar a fórmula.
                </div>
              </div>
            )}

            {/* ALERTA: methods desconhecidos caíram em "Outros" */}
            {data.conciliacao.porModalidade.outros > 0 && data.conciliacao.outrosDetalhe && data.conciliacao.outrosDetalhe.length > 0 && (
              <div className="mt-3 bg-rose-50 border-2 border-rose-400 rounded-lg p-3">
                <div className="text-xs font-bold text-rose-900 mb-1 flex items-center gap-1">
                  <AlertCircle className="w-4 h-4" /> PAGAMENTOS COM MÉTODO DESCONHECIDO: {brl(data.conciliacao.porModalidade.outros)}
                </div>
                <div className="text-[11px] text-rose-800 mb-2">
                  Estes pagamentos têm method que não está mapeado (deveria ser dinheiro/pix/credito/debito/crediario/vale_troca):
                </div>
                <div className="max-h-32 overflow-y-auto bg-white rounded p-2 text-[11px] font-mono space-y-0.5">
                  {data.conciliacao.outrosDetalhe.map((o, i) => (
                    <div key={i} className="flex justify-between gap-2 border-b border-rose-100 last:border-0 py-0.5">
                      <span className="text-rose-700 font-bold">method: "{o.method}"</span>
                      <span>{brl(o.valor)}</span>
                      <span className="text-slate-400">venda {String(o.saleId).slice(0, 8)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ALERTA: vendas onde Σ(itens) ≠ Σ(pagamentos) */}
            {data.conciliacao.vendasComDivergencia && data.conciliacao.vendasComDivergencia.length > 0 && (
              <div className="mt-3 bg-amber-50 border-2 border-amber-400 rounded-lg p-3">
                <div className="text-xs font-bold text-amber-900 mb-1 flex items-center gap-1">
                  <AlertCircle className="w-4 h-4" /> {data.conciliacao.vendasComDivergencia.length} VENDA(S) COM Σ(ITENS) ≠ Σ(PAGAMENTOS)
                </div>
                <div className="text-[11px] text-amber-800 mb-2">
                  Provável desconto manual não registrado em payment, OU venda quebrada:
                </div>
                <div className="max-h-40 overflow-y-auto bg-white rounded p-2 text-[11px] font-mono space-y-0.5">
                  {data.conciliacao.vendasComDivergencia.map((v) => (
                    <div key={v.saleId} className="grid grid-cols-2 sm:grid-cols-5 gap-2 border-b border-amber-100 last:border-0 py-0.5">
                      <span className="font-bold">{v.saleNumber}</span>
                      <span className="text-slate-500">total {brl(v.total)}</span>
                      {v.desconto != null && v.desconto > 0 && (
                        <span className="text-rose-600">desc −{brl(v.desconto)}</span>
                      )}
                      <span>pgto {brl(v.somaPagamentos)}</span>
                      <span className={v.diferenca > 0 ? 'text-rose-700 font-bold' : 'text-emerald-700 font-bold'}>
                        {v.diferenca > 0 ? '+' : ''}{brl(v.diferenca)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-800 p-3 rounded-lg flex items-center gap-2">
            <AlertCircle className="w-4 h-4" /> {error}
          </div>
        )}

        {/* Tabela */}
        <section className="bg-white border rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-100 border-b">
                <tr>
                  <th className="text-left px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Venda</th>
                  <th className="text-center px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Data</th>
                  <th className="text-center px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Hora</th>
                  <th className="text-left px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Código</th>
                  <th className="text-left px-2 py-2 font-bold text-slate-700">Produto</th>
                  <th className="text-center px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Qtd</th>
                  <th className="text-right px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Total</th>
                  <th className="text-left px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Cliente</th>
                  <th className="text-left px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Vendedora</th>
                  <th className="text-center px-2 py-2 font-bold text-slate-700 whitespace-nowrap">Loja</th>
                </tr>
              </thead>
              <tbody>
                {loading && (
                  <tr><td colSpan={10} className="py-12 text-center text-slate-400">
                    <Loader2 className="w-6 h-6 animate-spin inline mr-2" /> Carregando...
                  </td></tr>
                )}
                {!loading && data && data.linhas.length === 0 && (
                  <tr><td colSpan={10} className="py-12 text-center text-slate-400">
                    Nenhuma venda encontrada no período.
                  </td></tr>
                )}
                {!loading && data && (() => {
                  // Agrupa visualmente por saleId — cada vez que muda saleId,
                  // insere um cabecalho do grupo com #venda + cliente + pagamentos.
                  const rows: React.ReactNode[] = [];
                  let lastSaleId: string | null = null;
                  data.linhas.forEach((l, idx) => {
                    const isReturn = l.tipo === 'devolucao';
                    // Cabecalho do grupo
                    if (l.saleId !== lastSaleId) {
                      lastSaleId = l.saleId;
                      const pmts = l.paymentsBreakdown || [];
                      // Soma de items dessa venda (na ordem da lista)
                      const itensDessaVenda = data.linhas.filter((x) => x.saleId === l.saleId && x.tipo === l.tipo);
                      const qtdItens = itensDessaVenda.length;
                      const totalItens = itensDessaVenda.reduce((s, x) => s + x.total, 0);
                      rows.push(
                        <tr key={`group-${l.saleId}-${idx}`} className={`border-t-2 ${isReturn ? 'bg-rose-100' : 'bg-slate-100'}`}>
                          <td colSpan={10} className="px-3 py-2">
                            <div className="flex items-center justify-between gap-3 flex-wrap text-xs">
                              <div className="flex items-center gap-2">
                                <span className={`font-mono font-black text-sm ${isReturn ? 'text-rose-800' : 'text-slate-800'}`}>
                                  {isReturn ? '↩ DEVOLUÇÃO' : '🧾 VENDA'} #{l.saleNumber || String(l.saleId).slice(0, 8)}
                                </span>
                                <span className="text-slate-500">·</span>
                                <span className="text-slate-700">{fmtDate(l.data)} {l.hora}</span>
                                {l.customerName && (
                                  <>
                                    <span className="text-slate-500">·</span>
                                    <span className="font-bold text-slate-700">{l.customerName}</span>
                                  </>
                                )}
                                {l.sellerName && (
                                  <>
                                    <span className="text-slate-500">·</span>
                                    <span className="text-slate-600">vend. <b>{l.sellerName}</b></span>
                                  </>
                                )}
                                <span className="text-slate-500">·</span>
                                <span className="text-slate-600">{qtdItens} {qtdItens === 1 ? 'item' : 'itens'} · <b>{brl(totalItens)}</b></span>

                                {/* Excluir DUPLICATA — qualquer venda, mesmo com pagamento (master only) */}
                                {!isReturn && isMatrix && (
                                  <button
                                    onClick={async () => {
                                      const motivo = prompt(
                                        `🗑️ EXCLUIR VENDA DUPLICADA #${l.saleNumber || String(l.saleId).slice(0,8)}\n\n` +
                                        `Valor: R$ ${totalItens.toFixed(2).replace('.', ',')}\n` +
                                        `Vendedora: ${l.sellerName || '-'}\n` +
                                        `Loja: ${l.storeCode || '-'}\n\n` +
                                        `⚠ Use SÓ pra venda batida 2x por engano (antes do cupom fiscal).\n` +
                                        `✓ Marca como cancelada (some do relatório)\n` +
                                        `✗ NÃO mexe em estoque\n` +
                                        `✗ NÃO estorna pagamento — verifica no caixa manualmente\n\n` +
                                        `Motivo (>=3 chars):`
                                      );
                                      if (!motivo || motivo.trim().length < 3) return;
                                      const password = prompt('Senha MASTER:');
                                      if (!password) return;
                                      try {
                                        await api(`/pdv/sales/${l.saleId}/master/cancel-duplicada`, {
                                          method: 'POST',
                                          body: JSON.stringify({ motivo: motivo.trim(), password }),
                                        });
                                        alert('✓ Venda duplicada excluída!');
                                        buscar();
                                      } catch (e: any) {
                                        alert(`Erro: ${e?.message || e}`);
                                      }
                                    }}
                                    className="ml-2 text-[10px] font-bold bg-rose-600 hover:bg-rose-700 text-white px-2 py-0.5 rounded"
                                    title="Excluir venda duplicada (master)"
                                  >
                                    🗑️ Excluir duplicada
                                  </button>
                                )}
                                {/* GERAR PEDIDO ONLINE (17/08) — venda online que ficou sem
                                    card (link Pagar.me fechado pelo cron como crédito). Roteia
                                    a posteriori e devolve o estoque da loja vendedora. */}
                                {!isReturn && isMatrix && (
                                  <button
                                    onClick={() => void gerarPedidoOnline(l.saleId, l.saleNumber || String(l.saleId).slice(0, 8), l.storeCode)}
                                    className="ml-1 text-[10px] font-bold bg-teal-600 hover:bg-teal-700 text-white px-2 py-0.5 rounded"
                                    title="Venda online paga que ficou sem pedido/card — gera o pedido ON- agora"
                                  >
                                    📦 Gerar pedido online
                                  </button>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {!isReturn && pmts.length > 0 ? (
                                  pmts.map((p, i) => {
                                    const colors: Record<string, string> = {
                                      dinheiro: 'bg-emerald-100 text-emerald-800 border-emerald-300',
                                      pix: 'bg-cyan-100 text-cyan-800 border-cyan-300',
                                      credito: 'bg-blue-100 text-blue-800 border-blue-300',
                                      debito: 'bg-indigo-100 text-indigo-800 border-indigo-300',
                                      crediario: 'bg-rose-100 text-rose-800 border-rose-300',
                                      vale_troca: 'bg-slate-200 text-slate-800 border-slate-300',
                                    };
                                    const cls = colors[p.method] || 'bg-amber-100 text-amber-800 border-amber-300';
                                    return (
                                      <span key={i} className={`text-[10px] font-bold px-2 py-0.5 rounded border ${cls}`}>
                                        {p.method.toUpperCase().replace('_', ' ')}
                                        {p.bandeira && <span className="ml-1 opacity-80">{p.bandeira}</span>}
                                        <span className="ml-1 font-mono">{brl(p.valor)}</span>
                                      </span>
                                    );
                                  })
                                ) : isReturn ? (
                                  <span className="text-[10px] font-bold text-rose-700">SAÍDA DO ESTOQUE</span>
                                ) : (
                                  <>
                                    <span className="text-[10px] text-amber-700 font-bold">⚠ SEM PAGAMENTO REGISTRADO</span>
                                    {isMatrix && (
                                      <button
                                        onClick={async () => {
                                          const motivo = prompt(`Cancelar venda #${l.saleNumber} (R$ ${(itensDessaVenda.reduce((s,x)=>s+x.total,0)).toFixed(2).replace('.', ',')}) - venda ZUMBI sem pagamento?\n\n` +
                                            `✓ Marca como cancelada (some do relatório)\n` +
                                            `✓ NÃO mexe em estoque (peças já saíram na venda real)\n\n` +
                                            `Motivo (>=3 chars):`);
                                          if (!motivo || motivo.trim().length < 3) return;
                                          const password = prompt('Senha MASTER:');
                                          if (!password) return;
                                          try {
                                            await api(`/pdv/sales/${l.saleId}/master/cancel-zumbi`, {
                                              method: 'POST',
                                              body: JSON.stringify({ motivo: motivo.trim(), password }),
                                            });
                                            alert('✓ Venda zumbi cancelada com sucesso!');
                                            buscar();
                                          } catch (e: any) {
                                            alert(`Erro: ${e?.message || e}`);
                                          }
                                        }}
                                        className="ml-2 text-[10px] font-bold bg-rose-600 hover:bg-rose-700 text-white px-2 py-0.5 rounded"
                                        title="Cancelar essa venda zumbi (master)"
                                      >
                                        🗑️ Cancelar zumbi
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    }
                    // Linha do item
                    const rowClass = isReturn
                      ? 'border-b border-rose-100 bg-red-50/40 hover:bg-red-100/60 text-red-700'
                      : 'border-b border-slate-100 hover:bg-emerald-50/40';
                    rows.push(
                      <tr key={`${l.saleId}-${l.sku}-${idx}`} className={rowClass}>
                        <td className="px-2 py-1.5 font-mono text-xs whitespace-nowrap pl-6 text-slate-400">↳</td>
                        <td className="px-2 py-1.5 text-center text-xs whitespace-nowrap"></td>
                        <td className="px-2 py-1.5 text-center text-xs whitespace-nowrap"></td>
                        <td className="px-2 py-1.5 font-mono text-xs whitespace-nowrap">{l.sku}</td>
                        <td className="px-2 py-1.5 text-xs">
                          <div className="font-bold truncate max-w-[280px]" title={l.descricao}>{l.descricao}</div>
                          {(l.ref || l.cor || l.tamanho) && (
                            <div className="text-[10px] text-slate-500">
                              {l.ref && <span>{l.ref}</span>}
                              {l.cor && <span> · {l.cor}</span>}
                              {l.tamanho && <span> · {l.tamanho}</span>}
                            </div>
                          )}
                        </td>
                        <td className={`px-2 py-1.5 text-center font-bold tabular-nums whitespace-nowrap ${isReturn ? 'text-red-700' : ''}`}>
                          {l.qty}
                        </td>
                        <td className={`px-2 py-1.5 text-right font-bold tabular-nums whitespace-nowrap ${isReturn ? 'text-red-700' : 'text-emerald-700'}`}>
                          {brl(l.total)}
                        </td>
                        <td className="px-2 py-1.5 text-xs truncate max-w-[180px]" title={l.customerName ?? ''}>
                          <span className="text-slate-400">—</span>
                        </td>
                        <td className="px-2 py-1.5 text-xs whitespace-nowrap">
                          <span className={l.sellerOverride ? 'font-bold text-violet-700' : ''}>
                            {l.sellerOverride ? l.sellerName : '—'}
                          </span>
                          {!isReturn && l.itemId && isMatrix && (
                            <button
                              onClick={() => setEditSeller({
                                itemId: l.itemId!,
                                saleId: l.saleId,
                                currentName: l.sellerName || '',
                                produtoHint: `${l.ref || l.sku} ${l.cor || ''} ${l.tamanho || ''}`.trim(),
                              })}
                              className="ml-1 text-[10px] text-violet-600 hover:text-violet-900 underline font-bold"
                              title="Editar vendedora (master)"
                            >
                              ✎
                            </button>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-center whitespace-nowrap">
                          <span className="font-mono text-[10px] bg-slate-100 px-1.5 py-0.5 rounded">{l.storeCode}</span>
                        </td>
                      </tr>
                    );
                  });
                  return rows;
                })()}
              </tbody>
              {!loading && data && data.linhas.length > 0 && (
                <tfoot className="bg-slate-100 border-t-2">
                  <tr>
                    <td colSpan={5} className="px-2 py-2.5 text-right font-bold text-slate-700">TOTAL LÍQUIDO</td>
                    <td className="px-2 py-2.5 text-center font-bold tabular-nums">{data.totais.liquidoQtd}</td>
                    <td className="px-2 py-2.5 text-right font-bold tabular-nums">{brl(data.totais.liquidoValor)}</td>
                    <td colSpan={3}></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </section>
      </main>

      {gerarPedido && (
        <GerarPedidoOnlineModal
          saleLabel={gerarPedido.saleLabel}
          sale={gerarPedido.sale}
          storeCode={gerarPedido.storeCode}
          precisaEndereco={gerarPedido.precisaEndereco}
          stores={stores}
          onClose={() => setGerarPedido(null)}
          onConfirm={(body) => enviarGerarPedido(gerarPedido.saleId, body)}
        />
      )}
      {editSeller && (
        <EditSellerModal
          itemId={editSeller.itemId}
          saleId={editSeller.saleId}
          currentName={editSeller.currentName}
          produtoHint={editSeller.produtoHint}
          storeCode={storeCode}
          onClose={() => setEditSeller(null)}
          onSaved={() => { setEditSeller(null); buscar(); }}
        />
      )}
    </div>
  );
}

function EditSellerModal({
  itemId, saleId, currentName, produtoHint, storeCode, onClose, onSaved,
}: {
  itemId: string;
  saleId: string;
  currentName: string;
  produtoHint: string;
  storeCode?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [scope, setScope] = useState<'item' | 'sale'>('item');
  // Começa VAZIO de propósito: obriga escolher na lista (se iniciasse com a
  // atual, o Confirmar passava sem o usuário perceber que não escolheu)
  const [novoNome, setNovoNome] = useState('');
  const [motivo, setMotivo] = useState('');
  // SELEÇÃO em vez de digitação livre (dono 23/07): nome digitado errado
  // vira vendedora fantasma e some da comissão. Lista = cadastro de
  // funcionárias ativas.
  //
  // 04/08 (dono): SÓ as vendedoras DA LOJA. A lista vinha com a rede inteira e
  // dava pra atribuir a venda pra alguém que nunca pisou lá. O backend filtra
  // por origem + lojas de atuação (quem roda em duas lojas, como a Brenda,
  // continua aparecendo nas duas) + líder/gerente responsável.
  const [vendedoras, setVendedoras] = useState<Array<{ name: string; apelido?: string | null; storeCodeOrigin?: string | null }>>([]);
  // Escape hatch pra caso raro (ficha cadastrada na loja errada): traz a rede.
  const [todasLojas, setTodasLojas] = useState(false);
  useEffect(() => {
    const filtrandoLoja = !!storeCode && !todasLojas;
    api<any[]>(`/sellers${filtrandoLoja ? `?storeCode=${encodeURIComponent(storeCode!)}` : ''}`)
      .then((arr) => {
        const ativas = (arr || []).filter((s: any) => s.active !== false);
        ativas.sort((a: any, b: any) => {
          const aLoja = storeCode && a.storeCodeOrigin === storeCode ? 0 : 1;
          const bLoja = storeCode && b.storeCodeOrigin === storeCode ? 0 : 1;
          if (aLoja !== bLoja) return aLoja - bLoja;
          return String(a.name).localeCompare(String(b.name), 'pt-BR');
        });
        setVendedoras(ativas);
      })
      .catch(() => setVendedoras([]));
  }, [storeCode, todasLojas]);
  const [password, setPassword] = useState<string>(() => {
    try { return sessionStorage.getItem('flowops.masterPwd') || ''; } catch { return ''; }
  });
  const [savePwd, setSavePwd] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  async function save() {
    setErrMsg(null);
    const nome = novoNome.trim().toUpperCase();
    if (!nome || nome.length < 2) { setErrMsg('Escolha a vendedora na lista'); return; }
    if (!motivo || motivo.trim().length < 3) { setErrMsg('Motivo obrigatorio'); return; }
    if (!password) { setErrMsg('Senha obrigatoria'); return; }
    setSaving(true);
    try {
      const url = scope === 'item'
        ? `/pdv/caixa/master/sale-item/${itemId}/seller`
        : `/pdv/caixa/master/sale/${saleId}/seller`;
      await api(url, {
        method: 'PATCH',
        body: JSON.stringify({
          sellerName: nome,
          motivo: motivo.trim(),
          password,
        }),
      });
      if (savePwd) {
        try { sessionStorage.setItem('flowops.masterPwd', password); } catch {}
      }
      onSaved();
    } catch (e: any) {
      setErrMsg(e?.message || 'Falha ao salvar');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[9998] bg-black/60 flex items-center justify-center p-4" {...overlayClose(onClose)}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md p-5 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between mb-3">
          <div>
            <h3 className="text-lg font-black text-slate-900">👤 Editar Vendedora</h3>
            <p className="text-xs text-slate-500 truncate max-w-[280px]">{produtoHint}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl leading-none">×</button>
        </div>

        <div className="flex gap-1 mb-4 bg-slate-100 rounded-lg p-1">
          <button
            onClick={() => setScope('item')}
            className={`flex-1 py-2 text-xs font-bold rounded transition ${scope === 'item' ? 'bg-white text-violet-700 shadow' : 'text-slate-600'}`}
          >
            ✂️ Só esta peça
          </button>
          <button
            onClick={() => setScope('sale')}
            className={`flex-1 py-2 text-xs font-bold rounded transition ${scope === 'sale' ? 'bg-white text-violet-700 shadow' : 'text-slate-600'}`}
          >
            🧾 Venda inteira
          </button>
        </div>

        <div className="flex items-center justify-between mb-1">
          <label className="block text-xs font-bold text-slate-700">
            Nova vendedora *
            {storeCode && !todasLojas && (
              <span className="ml-1 font-normal text-slate-500">· só da LJ {storeCode}</span>
            )}
          </label>
          {storeCode && (
            <button
              type="button"
              onClick={() => { setTodasLojas((v) => !v); setNovoNome(''); }}
              className="text-[11px] font-bold text-violet-700 hover:text-violet-900 underline"
              title="Use só se a ficha da funcionária estiver cadastrada em outra loja"
            >
              {todasLojas ? `← só da LJ ${storeCode}` : 'ver todas as lojas'}
            </button>
          )}
        </div>
        <select
          value={novoNome}
          onChange={(e) => setNovoNome(e.target.value)}
          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm mb-3 font-medium bg-white focus:outline-none focus:ring-2 focus:ring-violet-500"
        >
          <option value="">— escolha a vendedora —</option>
          {vendedoras.map((v) => (
            <option key={v.name} value={v.name}>
              {v.name}
              {v.apelido ? ` (${v.apelido})` : ''}
              {v.storeCodeOrigin ? ` · LJ ${v.storeCodeOrigin}` : ''}
            </option>
          ))}
        </select>

        <label className="block text-xs font-bold text-slate-700 mb-1">Motivo *</label>
        <input
          type="text"
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="ex: dividir comissao entre duas vendedoras"
          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-violet-500"
        />

        <label className="block text-xs font-bold text-slate-700 mb-1">Senha (GERENTE ou superior)</label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="senha"
          autoComplete="current-password"
          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm mb-2 font-mono focus:outline-none focus:ring-2 focus:ring-violet-500"
        />
        <label className="flex items-center gap-2 text-[11px] text-slate-600 mb-3 cursor-pointer">
          <input type="checkbox" checked={savePwd} onChange={(e) => setSavePwd(e.target.checked)} />
          Lembrar senha nesta sessao
        </label>

        {errMsg && <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded p-2 mb-3">{errMsg}</div>}

        <div className="flex justify-end gap-2">
          <button onClick={onClose} disabled={saving}
            className="px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-100 rounded-lg disabled:opacity-40">
            Cancelar
          </button>
          <button onClick={save} disabled={saving}
            className="px-4 py-2 text-sm font-bold text-white bg-violet-600 hover:bg-violet-700 rounded-lg disabled:opacity-40">
            {saving ? 'Salvando...' : 'Confirmar'}
          </button>
        </div>

        <p className="mt-3 text-[10px] text-slate-400 leading-tight">
          {scope === 'item'
            ? '⚠️ Override apenas nesta peça. Outras peças da mesma venda permanecem com a vendedora original.'
            : '⚠️ Atualiza a vendedora da venda inteira e limpa overrides individuais.'}
        </p>
      </div>
    </div>
  );
}

/** Mesma régua do backend (`common/item-sem-estoque.ts`): FRETE e linha MANUAL não são peça. */
function linhaNaoEhPeca(it: any): boolean {
  const sku = String(it?.sku ?? '').trim().toUpperCase();
  const ref = String(it?.ref ?? '').trim().toUpperCase();
  if (!sku) return true;
  if (sku === 'FRETE' || ref === 'FRETE') return true;
  if (sku.startsWith('MANUAL-') || ref === 'MANUAL') return true;
  return false;
}

const ENTREGA_LABEL: Record<string, string> = {
  sedex: '⚡ SEDEX', pac: '📦 PAC', motoboy: '🛵 Motoboy', retirada: '🏬 Retirada na loja',
};

/**
 * Gera o pedido ON- de uma venda online FECHADA que ficou sem ele.
 *
 * PEÇAS ESCOLHIDAS (16/11, ordem do dono): "às vezes é somente peças
 * selecionadas que irão sair de outra loja para entrega" — a cliente levou
 * parte da sacola e só o resto viaja. Todas vêm marcadas; desmarcar é tirar
 * do pedido (a peça fica com a loja vendedora e o estoque dela NÃO volta).
 * A venda gera UM pedido só, então a escolha é feita de uma vez.
 *
 * Endereço: a venda que fechou sem CEP/forma de entrega (17/08, Sandra
 * Micheli: link pago, cron fechou, sem CEP) completa aqui — não existe outra
 * tela que edite endereço de venda finalizada; o backend grava na venda e
 * roteia na mesma chamada. Venda que já tem tudo mostra a entrega como está
 * e NÃO manda endereço nenhum: o que foi escolhido no caixa (SEDEX/PAC/
 * motoboy/retirada e a loja que atende) continua valendo.
 */
function GerarPedidoOnlineModal({
  saleLabel, sale, storeCode, precisaEndereco, stores, onClose, onConfirm,
}: {
  saleLabel: string;
  sale: any;
  storeCode: string | null;
  precisaEndereco: boolean;
  stores: StoreOption[];
  onClose: () => void;
  onConfirm: (body: Record<string, any>) => Promise<boolean>;
}) {
  /**
   * EM QUAL LOJA A CLIENTE RETIRA (23/12/2026, LP-003020). O select só dizia
   * "retira na loja vendedora" — e a venda que mais cai aqui é a da loja SITE,
   * que não tem balcão: o pedido nasceria "retira na loja 13" e loja nenhuma
   * o enxergaria como seu. Na loja-canal a escolha é obrigatória (o backend
   * recusa sem ela); nas outras o padrão continua sendo a vendedora.
   *
   * A lista vem de `lojas-entrega` (a mesma do caixa): já exclui a loja-canal
   * e diz o que cada loja TEM das peças. Se ela falhar, cai na lista de lojas
   * da tela — escolher às cegas é melhor do que não conseguir resgatar.
   */
  const canal = ehLojaCanal(sale?.storeCode || storeCode);
  const [lojaRetirada, setLojaRetirada] = useState<string>(sale?.entregaStoreCode || '');
  const [cobertura, setCobertura] = useState<Array<{
    code: string; name: string; cobertas?: number; total?: number; temTudo?: boolean; ehVendedora?: boolean;
  }> | null>(null);
  useEffect(() => {
    if (!precisaEndereco || !sale?.id) return;
    let off = false;
    api<any>(`/pdv/sales/${sale.id}/lojas-entrega`)
      .then((r) => { if (!off && Array.isArray(r?.lojas)) setCobertura(r.lojas); })
      .catch(() => {});
    return () => { off = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const lojasRetirada = (cobertura
    ?? stores.map((s) => ({ code: s.code, name: s.name } as { code: string; name: string; cobertas?: number; total?: number; temTudo?: boolean; ehVendedora?: boolean })))
    .filter((l) => !ehLojaCanal(l.code));
  const rotuloLoja = (l: { code: string; name: string; cobertas?: number; total?: number; temTudo?: boolean }) => {
    const nome = `${l.code} · ${l.name}`;
    if (!cobertura || !l.total) return nome;
    if (l.temTudo) return `${nome} — tem ${l.total > 1 ? 'todas as peças' : 'a peça'}`;
    return l.cobertas ? `${nome} — tem ${l.cobertas} de ${l.total}` : `${nome} — não tem a peça (vai de outra loja)`;
  };

  const itens: any[] = Array.isArray(sale?.items) ? sale.items : [];
  const pecas = itens.filter((it) => !linhaNaoEhPeca(it));
  const frete = itens
    .filter((it) => String(it?.sku ?? '').trim().toUpperCase() === 'FRETE' || String(it?.ref ?? '').trim().toUpperCase() === 'FRETE')
    .reduce((s, it) => s + (Number(it?.total) || 0), 0);
  const qtd = (it: any) => Math.max(1, Math.floor(Number(it?.qty) || 1));
  const [marcadas, setMarcadas] = useState<Set<string>>(() => new Set(pecas.map((it) => String(it.id))));
  const escolhidas = pecas.filter((it) => marcadas.has(String(it.id)));
  const pecasDaVenda = pecas.reduce((s, it) => s + qtd(it), 0);
  const pecasNoPedido = escolhidas.reduce((s, it) => s + qtd(it), 0);
  const parcial = pecasNoPedido < pecasDaVenda;
  const alternar = (id: string) =>
    setMarcadas((m) => { const n = new Set(m); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const [f, setF] = useState({
    nome: sale?.customerName || '',
    cep: sale?.customerCep || '',
    endereco: sale?.customerEndereco || '',
    numero: sale?.customerNumero || '',
    complemento: sale?.customerComplemento || '',
    bairro: sale?.customerBairro || '',
    cidade: sale?.customerCidade || '',
    uf: sale?.customerUf || '',
    entregaTipo: sale?.entregaTipo || 'sedex',
  });
  const [salvando, setSalvando] = useState(false);
  const [buscandoCliente, setBuscandoCliente] = useState(false);
  const set = (k: keyof typeof f) => ({
    value: String(f[k] ?? ''),
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setF((a) => ({ ...a, [k]: e.target.value })),
  });

  // Endereço da ficha da cliente (CPF) — a venda não tinha, mas o CRM pode ter.
  useEffect(() => {
    if (!precisaEndereco) return;
    const cpf = String(sale?.customerCpf || '').replace(/\D/g, '');
    if (cpf.length !== 11 || f.cep) return;
    let off = false;
    setBuscandoCliente(true);
    api<any>(`/pdv/customer-resume?cpf=${cpf}`)
      .then((r) => {
        if (off || !r?.found) return;
        const e = r.customer?.endereco;
        if (!e) return;
        setF((a) => ({
          ...a,
          nome: a.nome || r.customer?.name || '',
          cep: a.cep || e.cep || '',
          endereco: a.endereco || e.logradouro || '',
          numero: a.numero || e.numero || '',
          complemento: a.complemento || e.complemento || '',
          bairro: a.bairro || e.bairro || '',
          cidade: a.cidade || e.cidade || '',
          uf: a.uf || e.uf || '',
        }));
      })
      .catch(() => {})
      .finally(() => { if (!off) setBuscandoCliente(false); });
    return () => { off = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function buscarCep(v: string) {
    const cep = v.replace(/\D/g, '');
    if (cep.length !== 8) return;
    try {
      const r = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
      const d = await r.json();
      if (d?.erro) return;
      setF((a) => ({
        ...a,
        endereco: a.endereco || d.logradouro || '',
        bairro: a.bairro || d.bairro || '',
        cidade: a.cidade || d.localidade || '',
        uf: a.uf || String(d.uf || '').toUpperCase(),
      }));
    } catch { /* ViaCEP fora — digita na mão */ }
  }

  const retirada = f.entregaTipo === 'retirada';
  const cepOk = String(f.cep).replace(/\D/g, '').length === 8;
  // Retirada: sem endereço, mas na loja-canal precisa da loja onde ela busca.
  const enderecoOk = !precisaEndereco
    || (retirada ? (!canal || !!lojaRetirada) : (cepOk && f.endereco && f.cidade && f.uf));
  const pode = pecasNoPedido > 0 && enderecoOk;
  const campo = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-teal-500';
  const cepDaVenda = String(sale?.customerCep || '').replace(/\D/g, '');

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-lg font-bold text-slate-800">📦 Gerar pedido online — venda #{saleLabel}</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-xl leading-none">×</button>
        </div>
        <p className="mb-3 text-xs text-slate-500">
          {precisaEndereco ? (
            <>A venda fechou sem endereço/forma de entrega. Completa aqui e o pedido vai pra fila de roteamento
              (o estoque das peças marcadas que baixou na loja vendedora é devolvido).</>
          ) : (
            <>Cria o pedido ON- na fila de roteamento (card pra loja separar) e devolve o estoque das peças
              marcadas que baixou na loja {storeCode || '-'}. Use só pra venda online PAGA que não gerou pedido.</>
          )}
          {buscandoCliente && <span className="ml-1 text-teal-700">buscando ficha da cliente…</span>}
        </p>

        {/* PEÇAS — o que viaja neste pedido. Desmarcada = fica com a loja vendedora. */}
        <div className="mb-3 rounded-lg border border-slate-200">
          <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
              Peças do pedido · {pecasNoPedido} de {pecasDaVenda}
            </span>
            <span className="flex gap-3 text-[11px] font-bold">
              <button type="button" onClick={() => setMarcadas(new Set(pecas.map((it) => String(it.id))))} className="text-teal-700 hover:underline">
                Todas
              </button>
              <button type="button" onClick={() => setMarcadas(new Set())} className="text-slate-500 hover:underline">
                Nenhuma
              </button>
            </span>
          </div>
          <ul className="max-h-56 divide-y divide-slate-100 overflow-y-auto">
            {pecas.map((it) => {
              const id = String(it.id);
              const on = marcadas.has(id);
              return (
                <li key={id}>
                  <label className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs ${on ? '' : 'opacity-60'}`}>
                    <input type="checkbox" checked={on} onChange={() => alternar(id)} className="h-4 w-4 accent-teal-600" />
                    <span className="min-w-0 flex-1">
                      <span className={`block font-bold ${on ? 'text-slate-800' : 'text-slate-500 line-through'}`}>
                        {[it.ref, it.cor, it.tamanho].filter(Boolean).join(' · ') || it.sku}
                        {qtd(it) > 1 ? ` ×${qtd(it)}` : ''}
                      </span>
                      <span className="block truncate text-[10px] text-slate-500" title={it.descricao}>{it.descricao}</span>
                    </span>
                    <span className="font-mono text-xs font-bold text-emerald-700">{brl(Number(it.total) || 0)}</span>
                  </label>
                </li>
              );
            })}
            {!pecas.length && (
              <li className="px-3 py-2 text-xs text-amber-700">Esta venda não tem peça (só frete/linha manual) — não vira pedido.</li>
            )}
          </ul>
          <div className="border-t border-slate-200 px-3 py-1.5 text-[10px] leading-tight text-slate-500">
            {parcial ? (
              <>Pedido PARCIAL: as peças desmarcadas ficam com a loja vendedora e o estoque delas <b>não</b> volta. </>
            ) : (
              <>Desmarque o que fica com a loja vendedora (já saiu na sacola ou sai de lá). </>
            )}
            A venda gera <b>um</b> pedido só.{frete > 0 && <> Frete de {brl(frete)} vai junto.</>}
          </div>
        </div>

        {!precisaEndereco && (
          <div className="mb-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
            <div className="text-[11px] uppercase tracking-wide text-slate-400">Entrega (como foi escolhida no caixa)</div>
            <div className="font-bold">
              {ENTREGA_LABEL[String(sale?.entregaTipo || '')] || sale?.entregaTipo || 'não informada'}
              {sale?.entregaStoreCode ? ` · loja ${sale.entregaStoreCode}` : ''}
            </div>
            {cepDaVenda && (
              <div className="text-slate-600">
                {[sale?.customerEndereco, sale?.customerNumero].filter(Boolean).join(', ')}
                {sale?.customerCidade ? ` · ${sale.customerCidade}/${sale?.customerUf || ''}` : ''} · CEP {sale.customerCep}
              </div>
            )}
          </div>
        )}

        {precisaEndereco && (
          <div className="space-y-2.5">
            <div>
              <label className="text-[11px] uppercase tracking-wide text-slate-400">Forma de entrega</label>
              <select {...set('entregaTipo')} className={campo}>
                <option value="sedex">⚡ SEDEX</option>
                <option value="pac">📦 PAC</option>
                <option value="retirada">{canal ? '🏬 Retira numa loja' : '🏬 Retira na loja'}</option>
              </select>
            </div>
            {retirada && (
              <div>
                <label className="text-[11px] uppercase tracking-wide text-slate-400">Em qual loja a cliente retira</label>
                <select value={lojaRetirada} onChange={(e) => setLojaRetirada(e.target.value)} className={campo}>
                  <option value="">{canal ? 'Escolha a loja…' : `Na loja vendedora (${storeCode || '-'})`}</option>
                  {lojasRetirada
                    .filter((l) => canal || !l.ehVendedora)
                    .map((l) => (
                      <option key={l.code} value={l.code}>{rotuloLoja(l)}</option>
                    ))}
                </select>
                {canal && (
                  <div className="mt-1 text-[10px] leading-tight text-slate-500">
                    A loja SITE não tem balcão — o card do pedido nasce na loja escolhida.
                  </div>
                )}
              </div>
            )}
            <div>
              <label className="text-[11px] uppercase tracking-wide text-slate-400">Nome da destinatária</label>
              <input {...set('nome')} className={campo} />
            </div>
            {!retirada && (
              <>
                <div>
                  <label className="text-[11px] uppercase tracking-wide text-slate-400">CEP</label>
                  <input {...set('cep')} onBlur={(e) => void buscarCep(e.target.value)} className={campo} />
                </div>
                <div className="grid grid-cols-[1fr_90px] gap-2">
                  <div>
                    <label className="text-[11px] uppercase tracking-wide text-slate-400">Rua</label>
                    <input {...set('endereco')} className={campo} />
                  </div>
                  <div>
                    <label className="text-[11px] uppercase tracking-wide text-slate-400">Número</label>
                    <input {...set('numero')} className={campo} />
                  </div>
                </div>
                <div>
                  <label className="text-[11px] uppercase tracking-wide text-slate-400">Complemento</label>
                  <input {...set('complemento')} placeholder="Apto, bloco, fundos…" className={campo} />
                </div>
                <div>
                  <label className="text-[11px] uppercase tracking-wide text-slate-400">Bairro</label>
                  <input {...set('bairro')} className={campo} />
                </div>
                <div className="grid grid-cols-[1fr_70px] gap-2">
                  <div>
                    <label className="text-[11px] uppercase tracking-wide text-slate-400">Cidade</label>
                    <input {...set('cidade')} className={campo} />
                  </div>
                  <div>
                    <label className="text-[11px] uppercase tracking-wide text-slate-400">UF</label>
                    <input {...set('uf')} maxLength={2} className={campo} />
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        <div className="mt-4 flex gap-2">
          <button onClick={onClose} className="flex-1 rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50">
            Cancelar
          </button>
          <button
            onClick={async () => {
              setSalvando(true);
              const body: Record<string, any> = {};
              // Endereço só vai quando a venda não tinha — senão o que o caixa
              // escolheu (inclusive motoboy, que o select daqui não oferece) ficaria pra trás.
              if (precisaEndereco) {
                Object.assign(body, { ...f, uf: String(f.uf).toUpperCase() });
                // Loja de retirada: vazio = "na vendedora" (o backend zera o campo).
                if (retirada) body.entregaStoreCode = lojaRetirada || null;
              }
              if (parcial) body.itemIds = escolhidas.map((it) => String(it.id));
              const ok = await onConfirm(body);
              if (!ok) setSalvando(false);
            }}
            disabled={!pode || salvando}
            className="flex-1 rounded-lg bg-teal-600 px-4 py-2.5 text-sm font-black text-white hover:bg-teal-700 disabled:opacity-50"
          >
            {salvando ? 'Gerando…' : parcial ? `Gerar pedido (${pecasNoPedido} de ${pecasDaVenda} peças)` : 'Gerar pedido'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ModBox({ label, valor, cor }: { label: string; valor: number; cor: 'emerald' | 'cyan' | 'blue' | 'indigo' | 'rose' | 'slate' }) {
  const tones: Record<string, string> = {
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-700',
    cyan: 'bg-cyan-50 border-cyan-200 text-cyan-700',
    blue: 'bg-blue-50 border-blue-200 text-blue-700',
    indigo: 'bg-indigo-50 border-indigo-200 text-indigo-700',
    rose: 'bg-rose-50 border-rose-200 text-rose-700',
    slate: 'bg-slate-50 border-slate-200 text-slate-700',
  };
  return (
    <div className={`border rounded p-2 ${tones[cor]}`}>
      <div className="text-[9px] font-bold uppercase opacity-80">{label}</div>
      <div className="font-mono font-black text-xs">R$ {valor.toFixed(2).replace('.', ',')}</div>
    </div>
  );
}
