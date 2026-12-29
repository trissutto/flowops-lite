'use client';

/**
 * ConferenciaMatrizAlert — "tem pedido caro do site esperando a matriz".
 *
 * ORDEM DO DONO (29/12/2026, chargeback): pedido do site (LP) acima de
 * R$ 499 notifica PRIMEIRO a matriz; nenhuma loja recebe card até ela
 * conferir os dados da cliente e o pagamento. O servidor segura o card
 * (`common/conferencia-matriz.ts`) — este componente é o AVISO, em qualquer
 * tela da retaguarda:
 *
 *  - socket `conferencia-matriz:pendente` (sala 'admin') → toast + 2 beeps +
 *    Notification do SO, na hora em que o pagamento confirma;
 *  - ao abrir o sistema, se já há pedido esperando, UM toast-resumo (quem
 *    chegou depois do aviso não fica sem saber);
 *  - socket `conferencia-matriz:liberado` → o toast daquele pedido some em
 *    todas as telas (alguém já conferiu).
 *
 * O toast NÃO some sozinho: é pendência com dinheiro de cliente parado, não
 * notícia. Fecha no X, no clique ou quando o pedido é liberado. Push (app
 * fechado) e WhatsApp saem do backend. Oculto em /login e pra usuário de loja.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { getSocket } from '@/lib/socket';
import { api } from '@/lib/api';
import { ShieldAlert, X } from 'lucide-react';

interface Incoming {
  orderId?: string;
  wcOrderId?: number;
  number?: string;
  total?: number;
  customerName?: string;
  pagamento?: string | null;
}
interface Entry {
  key: string;
  href: string;
  titulo: string;
  linha: string;
}

const brl = (v: number) => `R$ ${(Number(v) || 0).toFixed(2).replace('.', ',')}`;

export default function ConferenciaMatrizAlert() {
  const pathname = usePathname();
  const [stack, setStack] = useState<Entry[]>([]);
  const audioRef = useRef<AudioContext | null>(null);

  const isLogin = pathname === '/login' || pathname?.startsWith('/login');

  // role do JWT — só a matriz (admin/operator) confere.
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => {
    try {
      const token =
        window.sessionStorage?.getItem('flowops_token') || window.localStorage?.getItem('flowops_token');
      if (!token) return;
      const parts = token.split('.');
      if (parts.length !== 3) return;
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      setRole(payload?.role || null);
    } catch {
      /* ignora */
    }
  }, []);
  const isMatriz = role === 'admin' || role === 'operator';

  useEffect(() => {
    if (isLogin || !isMatriz) return;
    let vivo = true;

    // Quem abre o sistema DEPOIS do aviso: um resumo do que já está parado.
    api<{ pedidos: Array<{ wcOrderId: number; number: string; total: number }> }>(
      '/orders/conferencia-matriz/pendentes',
    )
      .then((r) => {
        const n = r?.pedidos?.length || 0;
        if (!vivo || n === 0) return;
        const um = n === 1 ? r.pedidos[0] : null;
        setStack((prev) =>
          prev.some((x) => x.key === 'resumo')
            ? prev
            : [
                ...prev,
                {
                  key: 'resumo',
                  href: um ? `/pedidos/wc/${um.wcOrderId}` : '/separacao',
                  titulo: um ? `#${um.number} · ${brl(um.total)}` : `${n} pedidos aguardando`,
                  linha: 'Nenhuma loja recebeu. Confira os dados da cliente e o pagamento pra liberar.',
                },
              ],
        );
      })
      .catch(() => {
        /* sem rede: o socket e a fila da Separação continuam valendo */
      });

    const socket = getSocket();
    const onPendente = (p: Incoming) => {
      if (!p?.wcOrderId) return;
      const key = `pedido-${p.wcOrderId}`;
      setStack((prev) =>
        prev.some((x) => x.key === key)
          ? prev
          : [
              ...prev,
              {
                key,
                href: `/pedidos/wc/${p.wcOrderId}`,
                titulo: `#${p.number || p.wcOrderId} · ${brl(Number(p.total || 0))}`,
                linha: [p.customerName, p.pagamento].filter(Boolean).join(' · ') || 'Pedido do site',
              },
            ],
      );
      beep();
      desktopNotif(String(p.number || p.wcOrderId), brl(Number(p.total || 0)));
    };
    const onLiberado = (p: Incoming) => {
      if (!p?.wcOrderId) return;
      // O resumo pode estar contando este pedido — sai junto; a fila da
      // Separação continua mostrando o que sobrar.
      setStack((prev) => prev.filter((x) => x.key !== `pedido-${p.wcOrderId}` && x.key !== 'resumo'));
    };
    socket.on('conferencia-matriz:pendente', onPendente);
    socket.on('conferencia-matriz:liberado', onLiberado);
    return () => {
      vivo = false;
      socket.off('conferencia-matriz:pendente', onPendente);
      socket.off('conferencia-matriz:liberado', onLiberado);
    };
  }, [isLogin, isMatriz]);

  function beep() {
    try {
      if (!audioRef.current) {
        const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) return;
        audioRef.current = new Ctx();
      }
      const ctx = audioRef.current!;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      [0, 0.2, 0.4].forEach((t) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 520;
        osc.type = 'sine';
        gain.gain.setValueAtTime(0, ctx.currentTime + t);
        gain.gain.linearRampToValueAtTime(0.35, ctx.currentTime + t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.16);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + t);
        osc.stop(ctx.currentTime + t + 0.17);
      });
    } catch {
      /* ignora */
    }
  }

  function desktopNotif(numero: string, total: string) {
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(`🔒 Conferir pedido #${numero}`, {
          body: `${total} · pedido do site aguardando a conferência da matriz. Nenhuma loja recebeu.`,
          tag: `flowops-conferencia-${numero}`,
        });
      }
    } catch {
      /* ignora */
    }
  }

  if (isLogin || !isMatriz || stack.length === 0) return null;

  const fechar = (key: string) => setStack((prev) => prev.filter((x) => x.key !== key));

  return (
    <div className="fixed bottom-4 left-4 z-[9998] flex w-[330px] max-w-[92vw] flex-col gap-2">
      {stack.slice(-4).map((e) => (
        <div key={e.key} className="overflow-hidden rounded-xl border border-red-300 bg-white shadow-lg">
          <div className="flex items-start gap-2 p-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-red-100 text-red-700">
              <ShieldAlert className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-bold uppercase tracking-wide text-red-700">
                Conferir antes de separar
              </div>
              <div className="truncate text-sm font-bold text-slate-800">{e.titulo}</div>
              <div className="text-[11px] leading-snug text-slate-500">{e.linha}</div>
              <Link
                href={e.href}
                onClick={() => fechar(e.key)}
                className="mt-1 inline-block text-xs font-bold text-red-700 hover:underline"
              >
                Abrir pra conferir →
              </Link>
            </div>
            <button
              onClick={() => fechar(e.key)}
              className="shrink-0 rounded p-1 text-slate-400 hover:text-slate-700"
              aria-label="Fechar aviso"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
