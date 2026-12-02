// Addresses the end-to-end tests type, so they never call the Census geocoder.
// Set CVAS_FAKE_GEOCODE=1 for the local server to use this. An unknown address matches nothing.
const KNOWN = {
  '3100 belmont blvd, west richland, wa': { matchedAddress: '3100 BELMONT BLVD, WEST RICHLAND, WA, 99353', state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '8', sldl: '8', lat: 46.2905, lng: -119.3436 },
  '1 main st, spokane, wa': { matchedAddress: '1 MAIN ST, SPOKANE, WA, 99201', state: 'WA', county: 'Spokane County', place: 'Spokane', cd: '5', sldu: '3', sldl: '3', lat: 47.66, lng: -117.42 },
};
export async function fakeGeocode(address) {
  if (/fail/i.test(address)) throw new Error('geocoder down'); // lets a test see the "couldn't reach" path
  return KNOWN[String(address).toLowerCase().replace(/\s+/g, ' ').trim()] || null;
}
