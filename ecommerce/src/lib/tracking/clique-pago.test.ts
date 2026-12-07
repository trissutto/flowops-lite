import { describe, expect, it } from 'vitest';
import { classificarClique } from './clique-pago';

describe('classificarClique', () => {
  /**
   * O caso que motivou a regra: 436 das 645 sessões "Meta pago sem campanha"
   * de 01–06/12 eram exatamente isto — link de post/bio, origem deduzida do
   * referrer, `fbclid` pendurado pelo próprio Facebook.
   */
  it('fbclid de link orgânico (sem campanha) NÃO é pago, mas continua sendo Meta', () => {
    expect(classificarClique({ source: 'facebook', medium: 'referral', fbclid: 'IwAR0abc' })).toEqual({
      pago: false,
      plataforma: 'meta',
    });
  });

  it('fbclid sem referrer nenhum (navegador embutido do Instagram) também não é pago', () => {
    expect(classificarClique({ medium: 'direct', fbclid: 'IwAR0abc' })).toEqual({ pago: false, plataforma: 'meta' });
    expect(classificarClique({ fbclid: 'IwAR0abc' })).toEqual({ pago: false, plataforma: 'meta' });
  });

  it('anúncio do Meta com o modelo de UTM completo é pago', () => {
    expect(
      classificarClique({
        source: 'facebook',
        medium: 'paid_social',
        campaign: '|T| Vendas VLM-222',
        id: '120251157550690689',
        fbclid: 'IwAR0abc',
      }),
    ).toEqual({ pago: true, plataforma: 'meta' });
  });

  /** O caso que a regra antiga protegia — e que não pode ter sido perdido. */
  it('anúncio do Meta etiquetado pela metade (campanha sem utm_medium) continua pago', () => {
    expect(
      classificarClique({ source: 'facebook', medium: 'referral', campaign: 'Vendas Dezembro', fbclid: 'IwAR0abc' }),
    ).toEqual({ pago: true, plataforma: 'meta' });
    expect(classificarClique({ medium: 'direct', id: '120251157550690689', fbclid: 'IwAR0abc' })).toEqual({
      pago: true,
      plataforma: 'meta',
    });
  });

  it('link orgânico etiquetado à mão (utm_medium=social) não vira pago só por ter campanha', () => {
    expect(
      classificarClique({ source: 'instagram', medium: 'social', campaign: 'stories-dezembro', fbclid: 'IwAR0abc' }),
    ).toEqual({ pago: false, plataforma: 'meta' });
  });

  it('gclid sozinho continua sendo prova de anúncio do Google', () => {
    expect(classificarClique({ gclid: 'Cj0KCQ' })).toEqual({ pago: true, plataforma: 'google' });
    expect(classificarClique({ source: 'google', medium: 'referral', gbraid: '0AAAA' })).toEqual({
      pago: true,
      plataforma: 'google',
    });
    expect(classificarClique({ wbraid: '0AAAA' })).toEqual({ pago: true, plataforma: 'google' });
  });

  it('com os dois ids na mesma URL, o Google ganha', () => {
    expect(classificarClique({ gclid: 'Cj0KCQ', fbclid: 'IwAR0abc' })).toEqual({ pago: true, plataforma: 'google' });
  });

  it('utm_medium pago sem id de clique usa o canal como plataforma', () => {
    expect(classificarClique({ source: 'tiktok', medium: 'cpc', campaign: 'x' })).toEqual({
      pago: true,
      plataforma: 'tiktok',
    });
    expect(classificarClique({ medium: 'paid' })).toEqual({ pago: true, plataforma: 'nao-identificada' });
  });

  it('visita sem id de clique e sem mídia paga não é paga nem ganha plataforma', () => {
    expect(classificarClique({ source: 'google', medium: 'referral' })).toEqual({ pago: false, plataforma: null });
    expect(classificarClique({ source: 'instagram', medium: 'social', campaign: 'bio' })).toEqual({
      pago: false,
      plataforma: null,
    });
    expect(classificarClique(undefined)).toEqual({ pago: false, plataforma: null });
    expect(classificarClique(null)).toEqual({ pago: false, plataforma: null });
  });

  it('ignora id de clique vazio ou só com espaço', () => {
    expect(classificarClique({ fbclid: '  ', gclid: '' })).toEqual({ pago: false, plataforma: null });
  });
});
