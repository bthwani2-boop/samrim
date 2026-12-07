export function serviceCityLabel(city: string): string {
  switch (city) {
    case "sanaa": return "صنعاء";
    case "aden": return "عدن";
    default: return city;
  }
}
