## 1. Find the longest word
1. Add `longestWord(text)` to `words.js`: it returns the longest word, or "" for an empty text.
2. Ignore punctuation around words.
3. Check: add tests for it to `test.js` and run `node test.js`.

## 2. A command line
1. Add `cli.js`: `node cli.js <file>` prints how many words the file has.
2. A missing file gives a friendly message and exit code 1.
3. Check: run it on `README.md` and on a file that does not exist.

## 3. Show the longest word in the command line
Needs: 1, 2
1. `node cli.js <file> --longest` also prints the longest word.
2. Describe both commands in `README.md`.
3. Check: run it on `README.md`.
