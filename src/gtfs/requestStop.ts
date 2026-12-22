const REQUEST_SUFFIX = /(?:\s*\(\s*(?:na (?:[żz][ąa]danie|[żz]yczenie)|n\s*(?:[./]\s*[żz]|ż)\.?)\s*\)|\s+(?:na (?:[żz][ąa]danie|[żz]yczenie)|n\s*(?:[./]\s*[żz]|ż)\.?))\s*$/iu;

export function describeRequestStop(name: string, fromTimetable?: boolean) {
  const marker = REQUEST_SUFFIX.exec(name);
  return {
    name: (marker ? name.slice(0, marker.index) : name).trim(),
    onRequest: Boolean(fromTimetable || marker),
  };
}
