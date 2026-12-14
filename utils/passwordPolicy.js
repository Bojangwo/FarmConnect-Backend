module.exports = function validPassword(value) {
  return (
    typeof value === "string" &&
    value.length >= 12 &&
    Buffer.byteLength(value, "utf8") <= 72 &&
    value.trim().length >= 12
  );
};
