// MapLibre's NavigationControl turns its needle by the bearing, taking "up" in the CRS plane for north.
// In the HEALPix plane north is 45 degrees off "up", and further off in the polar caps, so this control
// turns the needle by the bearing from true north, and its button turns true north up.
import { NavigationControl, type Map as MaplibreMap, type NavigationControlOptions } from "maplibre-gl";
import { trueBearing } from "./switch.ts";

/** Where north points in the plane at (lng, lat), in degrees clockwise from "up". */
type North = (lng: number, lat: number) => number;

export class TrueNorthNavigationControl extends NavigationControl {
  constructor(options: NavigationControlOptions, north: North) {
    super(options);
    const pitch = !!options.visualizePitch, roll = !!options.visualizeRoll;
    const planeNorth = () => { const c = this._map.getCenter(); return north(c.lng, c.lat); };
    this._rotateCompassArrow = () => {
      const p = pitch ? this._map.getPitch() : 0, r = roll ? this._map.getRoll() : 0;
      const b = trueBearing(this._map.getBearing(), planeNorth());
      const scale = pitch ? 1 / Math.sqrt(Math.cos((p * Math.PI) / 180)) : 1;
      this._compassIcon.style.transform = `scale(${scale}) rotateZ(${-r}deg) rotateX(${p}deg) rotateZ(${-b}deg)`;
    };
    if (!this._compass) return;
    // Replace the button: the one built in super() resets the bearing to 0, which is not north here.
    // The compass is the last button, so the new one takes its place.
    const icon = this._compassIcon;
    this._compass.remove();
    this._compass = this._createButton("maplibregl-ctrl-compass", (e) => {
      const target: Parameters<MaplibreMap["easeTo"]>[0] = { bearing: planeNorth() };
      if (pitch) target.pitch = 0;
      if (roll) target.roll = 0;
      this._map.easeTo(target, { originalEvent: e });
    });
    this._compass.appendChild(icon);
  }
}
