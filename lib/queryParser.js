// rewrites ? placeholders to the $1 $2 $3 style that postgres and pglite want
//
// a ? is left alone in a string, a quoted identifier, a comment, or a dollar-quoted body, and in the ?|, ?&, and @? operators. the jsonb ? operator cannot be told apart from a placeholder, so a query that uses it needs disableQuestionMarkParamsForPostgres
//
// a query that has a $1 style placeholder already is returned as is
module.exports = query => {
  const n = query.length
  const isWordChar = char => /\w/.test(char || '')
  let out = ''
  let count = 0
  let i = 0

  // the index just past the quoted text that starts at i, in which a doubled quote is an escaped one
  function endOfQuoted (quote, backslashes) {
    let j = i + 1
    while (j < n) {
      if (backslashes && query[j] === '\\') j += 2
      else if (query[j] === quote && query[j + 1] === quote) j += 2
      else if (query[j] === quote) return j + 1
      else j++
    }
    return n
  }

  // the index just past the first end that is at or after from
  function endOf (end, from) {
    const stop = query.indexOf(end, from)
    return stop === -1 ? n : stop + end.length
  }

  while (i < n) {
    const char = query[i]
    const next = query[i + 1]
    let to = i + 1 // where the text that starts here ends

    if (char === '\'') {
      const isEscapeString = /[eE]/.test(query[i - 1] || '') && !isWordChar(query[i - 2]) // such as E'\'', which backslashes work in
      to = endOfQuoted('\'', isEscapeString)
    } else if (char === '"') {
      to = endOfQuoted('"', false)
    } else if (char === '-' && next === '-') {
      to = endOf('\n', i)
    } else if (char === '/' && next === '*') {
      // block comments can be nested in postgres
      let depth = 0
      to = i
      do {
        const pair = query.slice(to, to + 2)
        if (pair === '/*') depth++
        else if (pair === '*/') depth--
        to += pair === '/*' || pair === '*/' ? 2 : 1
      } while (depth > 0 && to < n)
    } else if (char === '$' && !isWordChar(query[i - 1])) {
      if (/[0-9]/.test(next || '')) return query
      const tag = query.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/) // starts a dollar-quoted body, such as $$ ... $$ or $fn$ ... $fn$
      if (tag) to = endOf(tag[0], i + tag[0].length)
    } else if (char === '?' && query[i - 1] !== '@') {
      // ?| and ?& are operators, but in ?|| and ?&& the ? is a placeholder that is followed by an operator
      const isOperator = (next === '|' || next === '&') && query[i + 2] !== next
      if (!isOperator) {
        out += '$' + (++count)
        i++
        continue
      }
    }

    out += query.slice(i, to)
    i = to
  }

  return out
}
