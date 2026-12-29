// returns a question naming the supported value that an unsupported one is probably a typo of, or an empty string if none is close enough
module.exports = (value, supported) => {
  let limit = Math.max(2, Math.ceil(value.length / 3)) // allow more typos in longer values
  let closest

  for (const candidate of supported) {
    // row[i] is the levenshtein distance between the letters of the value so far and the first i letters of the candidate
    let row = Array.from({ length: candidate.length + 1 }, (_, i) => i)
    for (const letter of value.toLowerCase()) {
      const nextRow = [row[0] + 1]
      for (let i = 1; i <= candidate.length; i++) {
        nextRow[i] = Math.min(row[i] + 1, nextRow[i - 1] + 1, row[i - 1] + (letter === candidate[i - 1].toLowerCase() ? 0 : 1))
      }
      row = nextRow
    }

    if (row.at(-1) <= limit) {
      closest = candidate
      limit = row.at(-1) - 1
    }
  }

  return closest ? ` Did you mean: ${closest}?` : ''
}
