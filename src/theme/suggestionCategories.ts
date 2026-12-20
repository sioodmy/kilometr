const suggestionCategories = {
  restaurant: { icon: 'Utensils', bg: '#4E2600', fg: '#FFB68F' },
  cafe: { icon: 'Coffee', bg: '#462A14', fg: '#F4C197' },
  bar: { icon: 'Beer', bg: '#471E3E', fg: '#F5B5E6' },
  hotel: { icon: 'Hotel', bg: '#3E1C14', fg: '#FFAD91' },
  medical: { icon: 'Pill', bg: '#0F381E', fg: '#81C784' },
  school: { icon: 'GraduationCap', bg: '#0D3559', fg: '#90CAF9' },
  education: { icon: 'GraduationCap', bg: '#0D3559', fg: '#90CAF9' },
  entertainment: { icon: 'Film', bg: '#381A4C', fg: '#CE93D8' },
  culture: { icon: 'Landmark', bg: '#381A4C', fg: '#DFB6F2' },
  nature: { icon: 'Mountain', bg: '#133A27', fg: '#8EE0B0' },
  fuel: { icon: 'Fuel', bg: '#422C00', fg: '#FFD54F' },
  train: { icon: 'Train', bg: '#00363A', fg: '#80DEEA' },
  tourism: { icon: 'Hotel', bg: '#3E1C14', fg: '#FF8A65' },
  sport: { icon: 'Dumbbell', bg: '#1A237E', fg: '#9FA8DA' },
  business: { icon: 'Briefcase', bg: '#22333D', fg: '#B8D4E3' },
  finance: { icon: 'Landmark', bg: '#263238', fg: '#C2D0D6' },
  civic: { icon: 'Landmark', bg: '#1E3142', fg: '#A8CEF0' },
  bank: { icon: 'Landmark', bg: '#263238', fg: '#B0BEC5' },
  church: { icon: 'Church', bg: '#333816', fg: '#DCE775' },
  worship: { icon: 'Church', bg: '#333816', fg: '#DCE775' },
} as const;

export function suggestionCategory(key: string) {
  return Object.hasOwn(suggestionCategories, key)
    ? suggestionCategories[key as keyof typeof suggestionCategories]
    : undefined;
}
