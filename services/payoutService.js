const Payout = require("../models/Payout");

const eligible = { paymentStatus: "paid", status: "completed", deliveryStatus: "delivered", buyerConfirmedDelivery: true, deliveryAgent: { $ne: null } };
function entries(order) {
  if (!order.farmer || !order.deliveryAgent || ![order.subtotal, order.deliveryFee, order.totalAmount, order.commissionAmount, order.farmerEarnings, order.deliveryEarnings].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0) || Math.abs(order.farmerEarnings + order.commissionAmount - order.subtotal) > 0.011 || Math.abs(order.deliveryEarnings - order.deliveryFee) > 0.011 || Math.abs(order.subtotal + order.deliveryFee - order.totalAmount) > 0.011) return null;
  return [{recipientType:"farmer", recipient:order.farmer, amount:order.farmerEarnings}, {recipientType:"deliveryAgent", recipient:order.deliveryAgent, amount:order.deliveryEarnings}];
}
async function prepare(order, session) {
  const rows = entries(order);
  if (!rows) throw new Error("Order financial breakdown requires review");
  for (const row of rows) {
    await Payout.updateOne({order:order._id, recipientType:row.recipientType}, {$setOnInsert:{order:order._id,...row,currency:"GMD",status:"pending"}}, {upsert:true,session,runValidators:true});
  }
}
module.exports = { eligible, entries, prepare };
