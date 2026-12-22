/**
 * Optional Telegram & generic JSON Webhook dispatcher for DMI Mirror flip signals.
 * Includes deduplication per (symbol, tf, candleTimestamp, dir) and cooldown throttling.
 */
export class AlertDispatcher {
  constructor(cfg) {
    this.telegramBotToken = cfg.telegramBotToken;
    this.telegramChatId = cfg.telegramChatId;
    this.webhookUrl = cfg.webhookUrl;
    this.cooldownMs = (cfg.alertCooldownSec || 60) * 1000;
    this.closedCandleOnly = cfg.closedCandleOnly;
    this.sentKeys = new Set();
    this.lastSentByPairTf = new Map();
  }

  get enabled() {
    return Boolean((this.telegramBotToken && this.telegramChatId) || this.webhookUrl);
  }

  formatText(alert) {
    const arrow = alert.dir === 'LONG' ? '🟢 LONG FLIP' : '🔴 SHORT FLIP';
    const sync = alert.mirrorSync ? '⇄ Mirror Sync' : 'Crossover';
    const align = alert.alignScore != null ? ` | Align: ${alert.alignScore}/9 ${alert.alignBias}` : '';
    const funding = Number.isFinite(alert.fundingRate)
      ? ` | Funding: ${(alert.fundingRate * 100).toFixed(4)}%`
      : '';
    return [
      `${arrow} — ${alert.symbol} (${alert.tf})`,
      `Bybit Linear · DMI(${alert.dmiLen}) · NO ADX · ${sync}`,
      `+DI: ${alert.plus.toFixed(2)} | −DI: ${alert.minus.toFixed(2)} | Spread: ${alert.spread >= 0 ? '+' : ''}${alert.spread.toFixed(2)}`,
      `Price: ${alert.price}${align}${funding}`,
      `Candle: ${new Date(alert.t).toISOString().replace('T', ' ').slice(0, 16)} UTC`
    ].join('\n');
  }

  async dispatch(alert) {
    if (!this.enabled) return false;
    if (this.closedCandleOnly && !alert.confirm) return false;

    const dedupeKey = `${alert.symbol}|${alert.tf}|${alert.t}|${alert.dir}`;
    if (this.sentKeys.has(dedupeKey)) return false;

    const pairTfKey = `${alert.symbol}|${alert.tf}`;
    const lastTs = this.lastSentByPairTf.get(pairTfKey) || 0;
    if (Date.now() - lastTs < this.cooldownMs) return false;

    this.sentKeys.add(dedupeKey);
    if (this.sentKeys.size > 2000) {
      const first = this.sentKeys.values().next().value;
      this.sentKeys.delete(first);
    }
    this.lastSentByPairTf.set(pairTfKey, Date.now());

    const text = this.formatText(alert);
    const tasks = [];

    if (this.telegramBotToken && this.telegramChatId) {
      const url = `https://api.telegram.org/bot${this.telegramBotToken}/sendMessage`;
      tasks.push(
        fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.telegramChatId,
            text,
            disable_web_page_preview: true
          })
        }).catch(err => console.error('[alerts] Telegram error:', err.message))
      );
    }

    if (this.webhookUrl) {
      tasks.push(
        fetch(this.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            content: text,
            text,
            signal: alert
          })
        }).catch(err => console.error('[alerts] Webhook error:', err.message))
      );
    }

    await Promise.allSettled(tasks);
    return true;
  }
}
