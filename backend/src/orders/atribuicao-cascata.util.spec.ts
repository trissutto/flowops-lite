import { montarCascataAtribuicao } from './atribuicao-cascata.util';

/**
 * O SELO "PAGO" DO PEDIDO — a mesma regra do site e do painel de conversão.
 *
 * Os casos espelham os de `clique-pago.test.ts` (e-commerce) de propósito: são
 * três cópias da mesma regra, e o pedido não pode aparecer como "pago" numa
 * tela e "orgânico" na outra.
 */
describe('montarCascataAtribuicao — o que conta como tráfego pago', () => {
  const plataformaDe = (c: ReturnType<typeof montarCascataAtribuicao>) =>
    c.degraus.find((d) => d.rotulo === 'Plataforma');

  it('link comum do Facebook (fbclid sem campanha) NÃO é pago, mas a plataforma continua Meta', () => {
    const c = montarCascataAtribuicao({
      trackingInfo: { attribution: { source: 'facebook', medium: 'referral', fbclid: 'IwAR0abc' } },
    } as any);
    expect(c.pago).toBe(false);
    expect(c.plataforma).toBe('meta');
    expect(c.resumo).toBe('Meta');
    expect(plataformaDe(c)?.detalhe).toContain('não é anúncio');
    expect(c.temCampanha).toBe(false);
  });

  it('fbclid sem referrer nenhum (navegador embutido do Instagram) também não é pago', () => {
    const c = montarCascataAtribuicao({
      trackingInfo: { attribution: { medium: 'direct', fbclid: 'IwAR0abc' } },
    } as any);
    expect(c.pago).toBe(false);
    expect(c.plataforma).toBe('meta');
    expect(c.titulo).toBe('Meta · sem campanha');
  });

  it('anúncio do Meta com o modelo de UTM completo é pago', () => {
    const c = montarCascataAtribuicao({
      utmSource: 'facebook',
      utmMedium: 'paid_social',
      utmCampaign: '|T| Vendas VLM-222',
      utmId: '120251157550690689',
      trackingInfo: { attribution: { fbclid: 'IwAR0abc' } },
    } as any);
    expect(c.pago).toBe(true);
    expect(c.plataforma).toBe('meta');
    expect(c.resumo).toContain('Meta (pago)');
    expect(plataformaDe(c)?.detalhe).toBe('Tráfego pago · paid_social');
  });

  /** O caso que a regra antiga protegia — e que não pode ter sido perdido. */
  it('anúncio do Meta etiquetado pela metade (campanha sem utm_medium) continua pago', () => {
    const comNome = montarCascataAtribuicao({
      utmCampaign: 'Vendas Dezembro',
      trackingInfo: { attribution: { source: 'facebook', medium: 'referral', fbclid: 'IwAR0abc' } },
    } as any);
    expect(comNome.pago).toBe(true);

    const soComId = montarCascataAtribuicao({
      utmId: '120251157550690689',
      trackingInfo: { attribution: { medium: 'direct', fbclid: 'IwAR0abc' } },
    } as any);
    expect(soComId.pago).toBe(true);
  });

  it('link orgânico etiquetado à mão (utm_medium=social) não vira pago só por ter campanha', () => {
    const c = montarCascataAtribuicao({
      utmSource: 'instagram',
      utmMedium: 'social',
      utmCampaign: 'stories-dezembro',
      trackingInfo: { attribution: { fbclid: 'IwAR0abc' } },
    } as any);
    expect(c.pago).toBe(false);
    expect(c.plataforma).toBe('meta');
    expect(c.temCampanha).toBe(true);
  });

  it('gclid (ou gbraid/wbraid) sozinho continua sendo prova de anúncio do Google', () => {
    for (const attribution of [{ gclid: 'Cj0KCQ' }, { gbraid: '0AAAA' }, { wbraid: '0AAAA' }]) {
      const c = montarCascataAtribuicao({ trackingInfo: { attribution } } as any);
      expect(c.pago).toBe(true);
      expect(c.plataforma).toBe('google');
    }
  });

  it('utm_medium pago sem id de clique continua pago', () => {
    const c = montarCascataAtribuicao({ utmSource: 'facebook', utmMedium: 'cpc' } as any);
    expect(c.pago).toBe(true);
    expect(c.plataforma).toBe('meta');
  });

  it('pedido sem id de clique e sem mídia paga não é pago', () => {
    const c = montarCascataAtribuicao({ utmSource: 'google', utmMedium: 'referral' } as any);
    expect(c.pago).toBe(false);
    expect(plataformaDe(c)?.detalhe).toBe('Mídia: referral');
  });

  it('pedido da live continua sem campanha e sem selo', () => {
    const c = montarCascataAtribuicao({ origemFixa: 'Live Commerce' } as any);
    expect(c.pago).toBe(false);
    expect(c.plataforma).toBeNull();
  });
});
