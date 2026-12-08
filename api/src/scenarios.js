export const SCENARIOS = [
  {
    id: 'highline-full-walk',
    name: 'High Line Full Walk (Elevated)',
    description:
      'Walk from street level at Gansevoort St up onto the High Line elevated park to W 23rd St.',
    landmark: 'highline',
    expectedBehavior:
      'elevation-aware ascends via Gansevoort St vertical access onto layer 1 (~13.5m ASL) and stays on the elevated deck; standard-2d flattens elevation to ~5m and may take synthetic 2D shortcuts.',
    origin: { lat: 40.7396, lng: -74.008, layer: 0 },
    destination: { lat: 40.7479, lng: -74.0049, layer: 1 },
  },
  {
    id: 'highline-vs-street',
    name: 'High Line vs. Street Below along 10th Ave',
    description:
      'Start on the elevated High Line at W 18th St and navigate down to street level at 10th Ave & W 20th St.',
    landmark: 'highline',
    expectedBehavior:
      'standard-2d jumps directly off the viaduct using synthetic 2D links; elevation-aware traverses the deck to a real stair, ramp, or elevator exit before reaching 10th Ave.',
    origin: { lat: 40.7446, lng: -74.0068, layer: 1 },
    destination: { lat: 40.7458, lng: -74.0059, layer: 0 },
  },
  {
    id: 'highline-midroute-enter-exit',
    name: 'Enter & Exit High Line Mid-Route',
    description:
      'Street-to-street trip from W 14th St to W 23rd St & 10th Ave where ascending the High Line mid-route is favorable.',
    landmark: 'highline',
    expectedBehavior:
      'elevation-aware climbs onto the High Line via vertical connectors (~4.5m to ~13.5m ASL), travels along the elevated park, and descends back to street level at W 23rd St.',
    origin: { lat: 40.7416, lng: -74.0081, layer: 0 },
    destination: { lat: 40.7479, lng: -74.0046, layer: 0 },
  },
  {
    id: 'brooklyn-bridge-crossing',
    name: 'Brooklyn Bridge Crossing (Manhattan -> Brooklyn)',
    description:
      'Cross the East River from City Hall Park in Manhattan to Cadman Plaza in Brooklyn via the Brooklyn Bridge promenade.',
    landmark: 'brooklyn_bridge',
    expectedBehavior:
      'elevation-aware models the parabolic arch profile rising from ~10m approaches to ~39m at mid-span and descending to ~10m; standard-2d flattens the entire crossing to ~5m.',
    origin: { lat: 40.7124, lng: -74.0048, layer: 0 },
    destination: { lat: 40.7004, lng: -73.9901, layer: 0 },
  },
  {
    id: 'tenth-ave-street-short',
    name: 'Short Street-Level Trip along 10th Ave',
    description:
      'Short street-level walk along 10th Ave directly beneath the High Line viaduct.',
    landmark: 'highline',
    expectedBehavior:
      'elevation-aware remains strictly on layer 0 street level (must NOT use elevated structure); standard-2d may falsely hop onto the elevated deck via synthetic 2D links.',
    origin: { lat: 40.7433, lng: -74.007, layer: 0 },
    destination: { lat: 40.7446, lng: -74.0061, layer: 0 },
  },
  {
    id: 'missing-osm-fallback',
    name: 'Incomplete/Missing OSM Data Edge Case',
    description:
      'Requests elevated layer 1 away from any elevated structure to demonstrate graceful layer-snapping fallback and warning reporting.',
    landmark: 'highline',
    expectedBehavior:
      'elevation-aware finds no layer 1 nodes within 150m, gracefully falls back to the nearest layer 0 street node within 1000m, and populates non-empty warnings[].',
    origin: { lat: 40.745, lng: -74.0005, layer: 1 },
    destination: { lat: 40.7465, lng: -74.0012, layer: 0 },
  },
];
