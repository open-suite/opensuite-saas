// A stand-in outbound relay for checking delivery status on a development
// machine: it refuses recipients with "reject" in the address for good (550),
// defers those with "later" (451, so the engine keeps retrying) and accepts
// everything else, delivering nowhere.
//
//   node tests/fake-relay.cjs [port]          (default 2525)
//   OS_MAIL_RELAY=127.0.0.1:2525:relay:relay dev/run.sh <name> <port>
const net = require('net')
const port = +(process.argv[2] || 2525)

net.createServer((sock) => {
  let data = false
  let buf = ''
  const say = (s) => sock.write(s + '\r\n')
  say('220 relay.test ESMTP')
  sock.on('data', (chunk) => {
    buf += chunk.toString('latin1')
    for (let i; (i = buf.indexOf('\r\n')) >= 0; ) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 2)
      if (data) {
        if (line === '.') {
          data = false
          say('250 2.0.0 Ok: queued')
        }
        continue
      }
      const cmd = line.slice(0, 4).toUpperCase()
      if (cmd === 'EHLO') sock.write('250-relay.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n')
      else if (cmd === 'HELO') say('250 relay.test')
      else if (cmd === 'AUTH') say('235 2.7.0 Authentication successful')
      else if (cmd === 'MAIL') say('250 2.1.0 Ok')
      else if (cmd === 'RCPT') {
        if (/reject/i.test(line)) say('550 5.7.1 From header is not permitted by this relay')
        else if (/later/i.test(line)) say('451 4.3.0 Mailbox temporarily unavailable, try again later')
        else say('250 2.1.5 Ok')
      } else if (cmd === 'DATA') {
        data = true
        say('354 End data with <CR><LF>.<CR><LF>')
      } else if (cmd === 'QUIT') {
        say('221 Bye')
        sock.end()
      } else if (cmd === 'RSET' || cmd === 'NOOP') say('250 Ok')
      else say('502 5.5.1 Command not implemented')
    }
  })
  sock.on('error', () => {})
}).listen(port, '127.0.0.1', () => console.log('fake relay on 127.0.0.1:' + port))
