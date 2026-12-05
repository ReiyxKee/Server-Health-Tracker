'use strict';
// Terminal prompts shared by `sht user` and the installer.
const readline = require('node:readline');

// Password prompt without echo; reads a line from stdin when not a terminal (scripts).
function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      const onData = (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { stdin.off('data', onData); stdin.pause(); resolve(buf.slice(0, i).replace(/\r$/, '')); } };
      stdin.on('data', onData);
      stdin.once('end', () => resolve(buf.replace(/\r?\n$/, '')));
      stdin.resume();
      return;
    }
    process.stdout.write(prompt);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let pw = '';
    const done = (err) => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stdout.write('\n');
      err ? reject(err) : resolve(pw);
    };
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return done();
        if (c === '\u0003') return done(new Error('cancelled'));
        if (c === '\u007f' || c === '\b') pw = pw.slice(0, -1);
        else if (c >= ' ') pw += c;
      }
    };
    stdin.on('data', onData);
  });
}

// Visible one-line question with a default answer.
function ask(question, def = '') {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const yesNo = /(y\/N|Y\/n)$/.test(question); // the y/N already shows the default
    rl.question(def && !yesNo ? `${question} [${def}]: ` : `${question}: `, (a) => { rl.close(); resolve(a.trim() || def); });
  });
}

module.exports = { askHidden, ask };
