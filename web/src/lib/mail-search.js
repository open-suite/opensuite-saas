// Gmail-style mail search parser: turns a human query like
//   from:alice is:unread has:attachment before:2025 "spar statement" -spam
// into both a JMAP Email/query FilterCondition (for Stalwart) and a fast
// local predicate (for instant in-memory results while the server answers).

const ROLE_ALIASES = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'drafts',
  drafts: 'drafts',
  archive: 'archive',
  trash: 'trash',
  bin: 'trash',
  spam: 'junk',
  junk: 'junk',
}

// parseDate turns YYYY, YYYY-MM, YYYY-MM-DD (or slash variants) into a UTC
// ISO-8601 timestamp for JMAP before/after filters.
function parseDate(raw, endOfPeriod = false) {
  const s = raw.replace(/\//g, '-')
  let m
  if ((m = /^(\d{4})$/.exec(s))) {
    const y = Number(m[1])
    return endOfPeriod ? new Date(Date.UTC(y + 1, 0, 1)).toISOString() : new Date(Date.UTC(y, 0, 1)).toISOString()
  }
  if ((m = /^(\d{4})-(\d{1,2})$/.exec(s))) {
    const y = Number(m[1]), mo = Number(m[2])
    if (mo < 1 || mo > 12) return null
    return endOfPeriod ? new Date(Date.UTC(y, mo, 1)).toISOString() : new Date(Date.UTC(y, mo - 1, 1)).toISOString()
  }
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
    const dt = new Date(Date.UTC(y, mo - 1, d + (endOfPeriod ? 1 : 0)))
    return isNaN(dt.getTime()) ? null : dt.toISOString()
  }
  return null
}

// parseRelative turns 7d, 2w, 3m, 1y into a UTC ISO-8601 cutoff relative to now.
function parseRelative(raw, now = Date.now()) {
  const m = /^(\d+)([dwmy])$/i.exec(raw)
  if (!m) return null
  const n = Number(m[1])
  if (!n) return null
  const unit = m[2].toLowerCase()
  const d = new Date(now)
  if (unit === 'd') d.setUTCDate(d.getUTCDate() - n)
  else if (unit === 'w') d.setUTCDate(d.getUTCDate() - n * 7)
  else if (unit === 'm') d.setUTCMonth(d.getUTCMonth() - n)
  else if (unit === 'y') d.setUTCFullYear(d.getUTCFullYear() - n)
  return d.toISOString()
}

// tokenize splits a search string into tokens, keeping quoted strings intact
// (both standalone "foo bar" and operator values like subject:"spar statement").
function tokenize(input) {
  const out = []
  let i = 0
  const n = input.length
  while (i < n) {
    while (i < n && /\s/.test(input[i])) i++
    if (i >= n) break
    let neg = false
    if (input[i] === '-' && i + 1 < n && !/\s/.test(input[i + 1])) {
      neg = true
      i++
    }
    let key = ''
    let val = ''
    const start = i
    // Check for key:value operator
    while (i < n && /[a-zA-Z_]/.test(input[i])) i++
    if (i > start && i < n && input[i] === ':') {
      key = input.slice(start, i).toLowerCase()
      i++ // skip ':'
    } else {
      i = start
    }
    if (i < n && input[i] === '"') {
      i++
      const vStart = i
      while (i < n && input[i] !== '"') i++
      val = input.slice(vStart, i)
      if (i < n && input[i] === '"') i++
    } else {
      const vStart = i
      while (i < n && !/\s/.test(input[i])) i++
      val = input.slice(vStart, i)
    }
    if (!val && !key) continue
    out.push({ neg, key, val })
  }
  return out
}

// parseMailSearch parses a query into structured clauses for JMAP and local search.
export function parseMailSearch(query, now = Date.now()) {
  const tokens = tokenize((query || '').trim())
  const clauses = []
  const freeWords = []
  for (const t of tokens) {
    const { neg, key, val } = t
    if (!key) {
      if (!/[\p{L}\p{N}]/u.test(val)) continue
      if (neg) clauses.push({ type: 'text', value: val, neg: true })
      else freeWords.push(val)
      continue
    }
    if (!val) continue
    switch (key) {
      case 'from':
      case 'to':
      case 'cc':
      case 'bcc':
      case 'subject':
        clauses.push({ type: key, value: val, neg })
        break
      case 'has':
        if (val.toLowerCase() === 'attachment' || val.toLowerCase() === 'attachments') {
          clauses.push({ type: 'hasAttachment', neg })
        } else {
          freeWords.push(`${key}:${val}`)
        }
        break
      case 'is': {
        const v = val.toLowerCase()
        if (v === 'unread') clauses.push({ type: 'unread', neg })
        else if (v === 'read') clauses.push({ type: 'unread', neg: !neg })
        else if (v === 'starred' || v === 'flagged') clauses.push({ type: 'starred', neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      case 'in': {
        const role = ROLE_ALIASES[val.toLowerCase()]
        if (role) clauses.push({ type: 'in', role, neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      case 'before': {
        const iso = parseDate(val, false)
        if (iso) clauses.push({ type: 'before', iso, neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      case 'after': {
        const iso = parseDate(val, false)
        if (iso) clauses.push({ type: 'after', iso, neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      case 'older_than': {
        const iso = parseRelative(val, now)
        if (iso) clauses.push({ type: 'before', iso, neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      case 'newer_than': {
        const iso = parseRelative(val, now)
        if (iso) clauses.push({ type: 'after', iso, neg })
        else freeWords.push(`${key}:${val}`)
        break
      }
      default:
        freeWords.push(`${key}:${val}`)
    }
  }
  if (freeWords.length) clauses.push({ type: 'text', value: freeWords.join(' '), neg: false })
  return { clauses, freeWords }
}

// jmapSearchFilter builds a JMAP Email/query filter from a search string.
// byRole(role) maps a role name ('inbox', 'sent', ...) to its mailbox id.
export function jmapSearchFilter(query, byRole = null, now = Date.now()) {
  const { clauses } = parseMailSearch(query, now)
  const conditions = []
  for (const c of clauses) {
    let cond = null
    let neg = c.neg
    switch (c.type) {
      case 'from': cond = { from: c.value }; break
      case 'to': cond = { to: c.value }; break
      case 'cc': cond = { cc: c.value }; break
      case 'bcc': cond = { bcc: c.value }; break
      case 'subject': cond = { subject: c.value }; break
      case 'text': cond = { text: c.value }; break
      case 'hasAttachment': cond = { hasAttachment: !neg }; neg = false; break
      case 'unread': cond = neg ? { hasKeyword: '$seen' } : { notKeyword: '$seen' }; neg = false; break
      case 'starred': cond = neg ? { notKeyword: '$flagged' } : { hasKeyword: '$flagged' }; neg = false; break
      case 'before': cond = { before: c.iso }; break
      case 'after': cond = { after: c.iso }; break
      case 'in': {
        const id = byRole?.(c.role)?.id
        if (id) cond = { inMailbox: id }
        break
      }
    }
    if (!cond) continue
    conditions.push(neg ? { operator: 'NOT', conditions: [cond] } : cond)
  }
  if (conditions.length === 0) return { text: (query || '').trim() }
  if (conditions.length === 1) return conditions[0]
  return { operator: 'AND', conditions }
}

const addrStr = (list) => (list || []).map((a) => `${a.name || ''} ${a.email || ''}`).join(' ').toLowerCase()

// matchesSearch evaluates parsed clauses against a single cached email for
// instant local search results while the server query is in flight.
export function matchesSearch(email, parsed, fullText, byRole = null) {
  for (const c of parsed.clauses) {
    let hit = true
    switch (c.type) {
      case 'from': hit = addrStr(email.from).includes(c.value.toLowerCase()); break
      case 'to': hit = addrStr(email.to).includes(c.value.toLowerCase()); break
      case 'cc': hit = addrStr(email.cc).includes(c.value.toLowerCase()); break
      case 'bcc': hit = addrStr(email.bcc).includes(c.value.toLowerCase()); break
      case 'subject': hit = (email.subject || '').toLowerCase().includes(c.value.toLowerCase()); break
      case 'hasAttachment': hit = !!email.hasAttachment; break
      case 'unread': hit = !email.keywords?.$seen; break
      case 'starred': hit = !!email.keywords?.$flagged; break
      case 'before': hit = !!email.receivedAt && email.receivedAt < c.iso; break
      case 'after': hit = !!email.receivedAt && email.receivedAt >= c.iso; break
      case 'in': {
        const id = byRole?.(c.role)?.id
        hit = id ? !!email.mailboxIds?.[id] : false
        break
      }
      case 'text': {
        const words = c.value.toLowerCase().split(/\s+/).filter(Boolean)
        hit = words.every((w) => fullText.includes(w))
        break
      }
    }
    if (c.neg ? hit : !hit) return false
  }
  return true
}
