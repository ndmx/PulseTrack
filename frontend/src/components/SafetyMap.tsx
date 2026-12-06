import { useEffect, useRef } from "react"
import L from "leaflet"
import "leaflet/dist/leaflet.css"
import type { SafetyIncident } from "../lib/safety"

type Props = {
  incidents: SafetyIncident[]
  center: [number, number] | null
  userLocation: [number, number] | null
  onSelect: (id: string) => void
  visible: boolean
}

export default function SafetyMap({ incidents, center, userLocation, onSelect, visible }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const pins = useRef<L.LayerGroup | null>(null)
  const you = useRef<L.LayerGroup | null>(null)
  const initialCenter = useRef(center)

  useEffect(() => {
    if (!host.current || map.current) return
    const start = initialCenter.current
    const instance = L.map(host.current, { zoomControl: false, scrollWheelZoom: false }).setView(start ?? [20, 0], start ? 13 : 2)
    L.control.zoom({ position: "bottomright" }).addTo(instance)
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 18,
    }).addTo(instance)
    pins.current = L.layerGroup().addTo(instance)
    map.current = instance
    return () => {
      instance.remove()
      map.current = null
      pins.current = null
    }
  }, [])

  useEffect(() => {
    const layer = pins.current
    if (!layer) return
    layer.clearLayers()
    incidents.forEach(incident => {
      if (incident.locationPending || incident.latitude === null || incident.longitude === null) return
      const color = incident.severity === "Urgent" ? "#c8102e" : incident.severity === "High" ? "#d9610a" : "#0e9a88"
      const marker = L.circleMarker([incident.latitude, incident.longitude], {
        radius: incident.severity === "Urgent" ? 10 : 8,
        color: "#fffcf7", weight: 2, fillColor: color, fillOpacity: 0.94,
      })
      marker.on("click", () => onSelect(incident.id))
      marker.addTo(layer)
    })
  }, [incidents, onSelect])

  useEffect(() => {
    if (center) map.current?.setView(center, 13)
  }, [center])

  useEffect(() => {
    const instance = map.current
    if (!instance) return
    you.current?.remove()
    you.current = null
    if (!userLocation) return
    const group = L.layerGroup().addTo(instance)
    L.circleMarker(userLocation, {
      radius: 18, stroke: false, fillColor: "#1d6fe8", fillOpacity: 0.18, interactive: false,
    }).addTo(group)
    L.circleMarker(userLocation, {
      radius: 6, color: "#fffcf7", weight: 2, fillColor: "#1d6fe8", fillOpacity: 1, interactive: false,
    }).addTo(group)
    you.current = group
    return () => { group.remove(); if (you.current === group) you.current = null }
  }, [userLocation])

  useEffect(() => {
    if (visible) window.setTimeout(() => map.current?.invalidateSize(), 60)
  }, [visible])

  return <div ref={host} className="safety-map-canvas" role="img" aria-label="Map of community incident locations. Select an incident from the list for an accessible detail view." />
}
