function roundCheckout(subtotalBututs, rawDeliveryFeeBututs) {
  const raw = subtotalBututs + rawDeliveryFeeBututs;
  if (![subtotalBututs, rawDeliveryFeeBututs, raw].every(Number.isSafeInteger) || subtotalBututs < 0 || rawDeliveryFeeBututs < 0) {
    throw Object.assign(new Error('Invalid checkout amount'), {statusCode: 400});
  }
  // Round total to nearest dalasi; never reduce the product subtotal or charge zero.
  const totalBututs = Math.max(100, Math.round(raw / 100) * 100, Math.ceil(subtotalBututs / 100) * 100);
  if (!Number.isSafeInteger(totalBututs)) throw Object.assign(new Error('Invalid checkout total'), {statusCode: 400});
  return {totalBututs, deliveryFeeBututs: totalBututs - subtotalBututs};
}
module.exports = { roundCheckout };
