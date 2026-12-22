const assert = require("assert");
const { countWords } = require("./words");

assert.strictEqual(countWords("one two three"), 3);
assert.strictEqual(countWords(""), 0);
console.log("all tests passed");
