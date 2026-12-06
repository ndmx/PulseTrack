import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import SafetyMap from "../components/SafetyMap"
import SafetyHeader from "../components/SafetyHeader"
import { categoryNames, matchesFeedScope, reportingAvailable, submitReport, subscribeIncidents, type FeedScope, type IncidentCategory, type IncidentSeverity, type ReportDraft, type ReportEvidence, type SafetyIncident } from "../lib/safety"
import "./safety.css"

const filters: Array<"all" | IncidentCategory> = ["all", ...Object.keys(categoryNames) as IncidentCategory[]]

const LOCATION_KEY = "pulsetrack.viewer-location"
const LOCATION_ASKED_KEY = "pulsetrack.location-asked"

function readViewerLocation(): [number, number] | null {
  try {
    const raw = localStorage.getItem(LOCATION_KEY)
    if (!raw) return null
    const data = JSON.parse(raw) as { latitude?: unknown, longitude?: unknown }
    if (typeof data.latitude !== "number" || typeof data.longitude !== "number") return null
    if (Math.abs(data.latitude) > 90 || Math.abs(data.longitude) > 180) return null
    return [data.latitude, data.longitude]
  } catch {
    return null
  }
}

function writeViewerLocation(latitude: number, longitude: number) {
  try { localStorage.setItem(LOCATION_KEY, JSON.stringify({ latitude, longitude })) } catch { /* private browsing */ }
}

function distanceKm(a: [number, number], b: [number, number]) {
  const radians = Math.PI / 180
  const lat = (b[0] - a[0]) * radians
  const lon = (b[1] - a[1]) * radians
  const value = Math.sin(lat / 2) ** 2 + Math.cos(a[0] * radians) * Math.cos(b[0] * radians) * Math.sin(lon / 2) ** 2
  return 12742 * Math.asin(Math.min(1, Math.sqrt(value)))
}

export function timeLabel(date: Date | null) {
  if (!date) return "Time unavailable"
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000))
  if (minutes < 2) return "Just now"
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

type DraftAttachment = ReportEvidence & { id: string, previewUrl?: string }

function contentTypeFor(file: File) {
  if (file.type) return file.type.split(";")[0]
  const extension = file.name.split(".").pop()?.toLowerCase() ?? ""
  const image: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif", bmp: "image/bmp" }
  const audio: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", mp3: "audio/mpeg", wav: "audio/wav", webm: "audio/webm", caf: "audio/x-caf" }
  return image[extension] ?? audio[extension] ?? ""
}

function preparePhoto(file: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      const longest = Math.max(image.width, image.height) || 1
      const scale = Math.min(1, 1600 / longest)
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(image.width * scale))
      canvas.height = Math.max(1, Math.round(image.height * scale))
      const context = canvas.getContext("2d")
      if (!context) { URL.revokeObjectURL(url); reject(new Error("This photo could not be prepared.")); return }
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      canvas.toBlob(blob => {
        URL.revokeObjectURL(url)
        if (blob) resolve(blob)
        else reject(new Error("This photo could not be prepared."))
      }, "image/jpeg", 0.82)
    }
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("unread")) }
    image.src = url
  })
}

function ReportDialog({ onClose, onCreated }: { onClose: () => void, onCreated: (id: string) => void }) {
  const [title, setTitle] = useState("")
  const [summary, setSummary] = useState("")
  const [category, setCategory] = useState<IncidentCategory>("community")
  const [severity, setSeverity] = useState<IncidentSeverity>("Medium")
  const [neighborhood, setNeighborhood] = useState("")
  const [coordinate, setCoordinate] = useState<[number, number] | null>(null)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [cameraOn, setCameraOn] = useState(false)
  const [recording, setRecording] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const photoPicker = useRef<HTMLInputElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const cameraStream = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recordStarted = useRef(0)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose() }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      cameraStream.current?.getTracks().forEach(track => track.stop())
      const recorder = recorderRef.current
      if (recorder) {
        recorder.onstop = null
        recorder.stream.getTracks().forEach(track => track.stop())
        if (recorder.state !== "inactive") recorder.stop()
      }
    }
  }, [onClose])

  useEffect(() => {
    if (cameraOn && videoRef.current && cameraStream.current) {
      videoRef.current.srcObject = cameraStream.current
      void videoRef.current.play()
    }
  }, [cameraOn])

  function stopCamera() {
    cameraStream.current?.getTracks().forEach(track => track.stop())
    cameraStream.current = null
    setCameraOn(false)
  }

  function removeAttachment(id: string) {
    setAttachments(current => {
      const target = current.find(item => item.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return current.filter(item => item.id !== id)
    })
  }

  async function addAttachment(blob: Blob, kind: "photo" | "voice", filename: string, contentType: string, durationSeconds?: number) {
    if (attachments.length >= 4) { setMessage("You can attach up to 4 photos or recordings."); return }
    let file = blob
    let type = contentType
    let name = filename
    if (kind === "photo") {
      try {
        file = await preparePhoto(blob)
        type = "image/jpeg"
        name = filename.replace(/\.\w+$/, "") + ".jpg"
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "unread" || !contentType.startsWith("image/") || blob.size > 10 * 1024 * 1024 - 1) {
          setMessage("This photo could not be read. Try a JPEG or PNG, or choose it from Files.")
          return
        }
      }
    }
    if (file.size <= 0 || file.size > 10 * 1024 * 1024 - 1) { setMessage("Each photo or recording must be under 10 MB."); return }
    const previewUrl = kind === "photo" ? URL.createObjectURL(file) : undefined
    setAttachments(current => [...current, { id: crypto.randomUUID(), kind, blob: file, contentType: type, filename: name, durationSeconds, previewUrl }])
    setMessage("")
  }

  async function openCamera() {
    if (!navigator.mediaDevices?.getUserMedia) { setMessage("This browser cannot open the camera. Choose a photo or a file instead."); return }
    try {
      stopCamera()
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
      cameraStream.current = stream
      setCameraOn(true)
      setMessage("")
    } catch {
      setMessage("Camera access was not granted. You can choose a photo or a file instead.")
    }
  }

  function takePhoto() {
    const video = videoRef.current
    if (!video) return
    const canvas = document.createElement("canvas")
    canvas.width = video.videoWidth || 1280
    canvas.height = video.videoHeight || 720
    canvas.getContext("2d")?.drawImage(video, 0, 0)
    canvas.toBlob(blob => {
      if (!blob) { setMessage("The photo could not be captured."); return }
      void addAttachment(blob, "photo", "camera.jpg", "image/jpeg")
      stopCamera()
    }, "image/jpeg", 0.82)
  }

  function chooseFile(file: File | undefined) {
    if (!file) return
    const type = contentTypeFor(file)
    if (type.startsWith("image/")) void addAttachment(file, "photo", file.name || "photo.jpg", type)
    else if (type.startsWith("audio/")) void addAttachment(file, "voice", file.name || "voice.m4a", type)
    else setMessage("Choose a photo or an audio file.")
  }

  async function toggleRecording() {
    if (recording) { recorderRef.current?.stop(); return }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setMessage("This browser cannot record audio. You can attach an audio file instead.")
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : MediaRecorder.isTypeSupported("audio/mp4") ? "audio/mp4" : ""
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      const chunks: Blob[] = []
      recorder.ondataavailable = event => { if (event.data.size > 0) chunks.push(event.data) }
      recorder.onstop = () => {
        stream.getTracks().forEach(track => track.stop())
        const type = (recorder.mimeType || mimeType || "audio/webm").split(";")[0]
        const blob = new Blob(chunks, { type })
        const seconds = Math.max(1, Math.round((Date.now() - recordStarted.current) / 1000))
        setRecording(false)
        recorderRef.current = null
        if (blob.size <= 0) { setMessage("The recording was empty. Try again."); return }
        void addAttachment(blob, "voice", type.includes("mp4") ? "voice.m4a" : "voice.webm", type, seconds)
      }
      recorderRef.current = recorder
      recordStarted.current = Date.now()
      recorder.start()
      setRecording(true)
      setMessage("")
      window.setTimeout(() => { if (recorder.state === "recording") recorder.stop() }, 60_000)
    } catch {
      setMessage("Microphone access was not granted. You can attach an audio file instead.")
    }
  }

  function locate() {
    if (!navigator.geolocation) { setMessage("This browser cannot provide a location."); return }
    setMessage("Requesting location…")
    navigator.geolocation.getCurrentPosition(
      position => {
        setCoordinate([position.coords.latitude, position.coords.longitude])
        setMessage("Location added. The public report will use the app's location privacy policy.")
      },
      () => setMessage("Location is required to submit a report. Allow location access and try again."),
      { enableHighAccuracy: true, timeout: 15000 },
    )
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!coordinate) { setMessage("Add your location before sending the report."); return }
    const draft: ReportDraft = {
      title: title.trim(), summary: summary.trim(), category, severity,
      neighborhood: neighborhood.trim() || "Nearby area",
      latitude: coordinate[0], longitude: coordinate[1],
    }
    if (draft.title.length < 4 || draft.summary.length < 10) {
      setMessage("Add a title of at least 4 characters and details of at least 10 characters.")
      return
    }
    if (recording) { setMessage("Stop the recording before sending the report."); return }
    setBusy(true)
    setMessage("")
    stopCamera()
    try { onCreated(await submitReport(draft, attachments)) }
    catch (error) { setMessage(error instanceof Error ? error.message : "The report could not be sent. Please try again.") }
    finally { setBusy(false) }
  }

  return <div className="safety-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <section className="safety-dialog" role="dialog" aria-modal="true" aria-labelledby="report-heading">
      <div className="safety-dialog-head"><div><p className="safety-eyebrow">New community report</p><h2 id="report-heading">Report an incident</h2></div><button type="button" className="safety-icon-button" onClick={onClose} aria-label="Close report form">×</button></div>
      <p className="safety-muted">Share what happened and where. Your current location is required to send a report.</p>
      <form onSubmit={submit} className="safety-form">
        <button autoFocus type="button" className="safety-location-button" onClick={locate}>{coordinate ? "Location added · Update" : "Add current location (required)"}</button>
        {message && <p role="status" className="safety-form-message">{message}</p>}
        <label>Short title<input required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} placeholder="What happened?" /></label>
        <label>Details<textarea required maxLength={2000} rows={4} value={summary} onChange={event => setSummary(event.target.value)} placeholder="Include useful details without naming private individuals." /></label>
        <div className="safety-form-row">
          <label>Category<select value={category} onChange={event => setCategory(event.target.value as IncidentCategory)}>{Object.entries(categoryNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Severity<select value={severity} onChange={event => setSeverity(event.target.value as IncidentSeverity)}>{["Low", "Medium", "High", "Urgent"].map(value => <option key={value}>{value}</option>)}</select></label>
        </div>
        <label>Area or landmark<input maxLength={120} value={neighborhood} onChange={event => setNeighborhood(event.target.value)} placeholder="Optional" /></label>
        <fieldset className="safety-evidence-field">
          <legend>Photo or voice</legend>
          <p className="safety-fineprint">Use the camera, microphone, photo library, or a file. Up to 4, under 10 MB each.</p>
          <div className="safety-evidence-actions">
            <button type="button" className="safety-location-button" onClick={() => void openCamera()} disabled={busy}>Camera</button>
            <button type="button" className="safety-location-button" onClick={() => photoPicker.current?.click()} disabled={busy}>Photos</button>
            <button type="button" className="safety-location-button" onClick={() => filePicker.current?.click()} disabled={busy}>File</button>
            <button type="button" className="safety-location-button" onClick={() => void toggleRecording()} disabled={busy} aria-pressed={recording}>{recording ? "Stop recording" : "Microphone"}</button>
          </div>
          <input ref={photoPicker} className="safety-file-input" type="file" accept="image/*" onChange={event => { chooseFile(event.target.files?.[0]); event.target.value = "" }} />
          <input ref={filePicker} className="safety-file-input" type="file" onChange={event => { chooseFile(event.target.files?.[0]); event.target.value = "" }} />
          {cameraOn && <div className="safety-capture"><video ref={videoRef} autoPlay playsInline muted /><div className="safety-evidence-actions"><button type="button" className="safety-primary-button" onClick={takePhoto}>Use this photo</button><button type="button" className="safety-location-button" onClick={stopCamera}>Close camera</button></div></div>}
          {attachments.length > 0 && <ul className="safety-evidence">{attachments.map(item => <li key={item.id}><span>{item.previewUrl ? <img src={item.previewUrl} alt="" /> : null}<strong>{item.kind === "photo" ? "Photo" : "Voice"}</strong>{item.durationSeconds ? <span>{item.durationSeconds}s</span> : null}</span><button type="button" onClick={() => removeAttachment(item.id)} disabled={busy}>Remove</button></li>)}</ul>}
        </fieldset>
        <p className="safety-fineprint">Your exact location is used by the backend for validation. Public location is revealed only under the app's privacy policy. Photos and voice notes stay attached to the report and are not shown on the public map. Do not use PulseTrack to request emergency help.</p>
        <button className="safety-primary-button" type="submit" disabled={busy}>{busy ? "Sending report…" : "Send report"}</button>
      </form>
    </section>
  </div>
}

export default function SafetyPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [incidents, setIncidents] = useState<SafetyIncident[]>([])
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [category, setCategory] = useState<"all" | IncidentCategory>("all")
  const [scope, setScope] = useState<FeedScope>("all")
  const [search, setSearch] = useState("")
  const remembered = readViewerLocation()
  const [center, setCenter] = useState<[number, number] | null>(remembered)
  const [userLocation, setUserLocation] = useState<[number, number] | null>(remembered)
  const [locating, setLocating] = useState(false)
  const [nearbyOnly, setNearbyOnly] = useState(false)
  const [mobileView, setMobileView] = useState<"feed" | "map">(location.pathname === "/feed" ? "feed" : "map")
  const [showReport, setShowReport] = useState(false)
  const [locationMessage, setLocationMessage] = useState("")

  useEffect(() => subscribeIncidents(
    items => { setIncidents(items); setLoading(false); setError("") },
    cause => { setLoading(false); setError(cause.message || "Live reports could not be loaded.") },
  ), [])

  useEffect(() => { setMobileView(location.pathname === "/feed" ? "feed" : "map") }, [location.pathname])
  useEffect(() => { if (reportingAvailable && new URLSearchParams(location.search).has("report")) setShowReport(true) }, [location.search])

  const filtered = useMemo(() => incidents.filter(incident => {
    if (!matchesFeedScope(incident, scope)) return false
    if (category !== "all" && incident.category !== category) return false
    if (nearbyOnly && center) {
      if (incident.latitude === null || incident.longitude === null) return false
      if (distanceKm(center, [incident.latitude, incident.longitude]) > 25) return false
    }
    const queryText = search.trim().toLowerCase()
    return !queryText || [incident.title, incident.summary, incident.neighborhood, incident.category].some(value => value.toLowerCase().includes(queryText))
  }), [incidents, scope, category, search, nearbyOnly, center])
  const publicLocationCount = incidents.filter(item => !item.locationPending && item.latitude !== null && item.longitude !== null).length

  const selectIncident = useCallback((id: string) => navigate(`/incident/${encodeURIComponent(id)}`), [navigate])

  const requestLocation = useCallback((nearby: boolean, announce: boolean) => {
    if (!navigator.geolocation) {
      if (announce) setLocationMessage("Location is unavailable in this browser.")
      return
    }
    setLocating(true)
    if (nearby) setLocationMessage("Finding your location…")
    navigator.geolocation.getCurrentPosition(position => {
      const next: [number, number] = [position.coords.latitude, position.coords.longitude]
      writeViewerLocation(next[0], next[1])
      setUserLocation(next)
      setCenter(next)
      setLocating(false)
      if (nearby) {
        setNearbyOnly(true)
        setLocationMessage("Showing reports within 25 km of you from the latest live reports.")
      }
    }, () => {
      setLocating(false)
      if (announce) setLocationMessage("Location access was not granted. You can still browse recent reports.")
    }, { enableHighAccuracy: false, maximumAge: 60_000, timeout: 12_000 })
  }, [])

  useEffect(() => {
    let cancel = false
    const refresh = () => { if (!cancel) requestLocation(false, false) }
    let asked = false
    try { asked = localStorage.getItem(LOCATION_ASKED_KEY) === "1" } catch { asked = false }
    if (!asked) {
      try { localStorage.setItem(LOCATION_ASKED_KEY, "1") } catch { /* private browsing */ }
      refresh()
      return () => { cancel = true }
    }
    const permissions = navigator.permissions
    if (!permissions?.query) {
      if (readViewerLocation()) refresh()
      return () => { cancel = true }
    }
    permissions.query({ name: "geolocation" }).then(status => {
      if (!cancel && status.state === "granted") refresh()
    }).catch(() => {
      if (!cancel && readViewerLocation()) refresh()
    })
    return () => { cancel = true }
  }, [requestLocation])

  return <div className="safety-site">
    <SafetyHeader onReport={() => setShowReport(true)} />
    <main className="safety-main">
      <section className="safety-intro"><div><p className="safety-eyebrow">PulseTrackr · Community safety</p><h1>{mobileView === "feed" ? "Community feed" : "Safety around you"}</h1><p>See public incident reports from the last 24 hours. Choose a report to read its details, or share what you have witnessed.</p></div><div className="safety-intro-actions"><button type="button" className="safety-location-button" onClick={() => requestLocation(true, true)}>{nearbyOnly ? "Update location" : "Near me"}</button>{reportingAvailable && <button type="button" className="safety-primary-button" onClick={() => setShowReport(true)}>Report an incident</button>}</div></section>
      <div className="safety-disclaimer"><strong>Before you act</strong><span>Community reports may be unconfirmed. For immediate danger, contact local emergency services.</span></div>
      <section className={`safety-workspace safety-workspace--${mobileView}`} aria-label="Live incident map and feed">
        <div className={`safety-map-panel ${mobileView === "feed" ? "safety-mobile-hidden" : ""}`}><div className="safety-map-head"><div><p className="safety-eyebrow">Live map</p><h2>Map</h2></div><span>{publicLocationCount} public {publicLocationCount === 1 ? "location" : "locations"}</span></div><div className="safety-map-wrap"><SafetyMap incidents={incidents} center={center} userLocation={userLocation} onSelect={selectIncident} visible={mobileView === "map"} /><button type="button" className={`safety-locate ${userLocation ? "is-active" : ""}`} onClick={() => requestLocation(false, true)} aria-label="Show my location" aria-pressed={Boolean(userLocation)} aria-busy={locating}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" /><circle cx="12" cy="12" r="7.2" fill="none" /><path d="M12 2.2v3.1M12 18.7v3.1M2.2 12h3.1M18.7 12h3.1" /></svg></button></div><div className="safety-map-foot">{publicLocationCount === 0 ? "No public report locations in the last 24 hours." : "Pins use approximate public locations. Some reports stay off the map to protect privacy."}</div></div>
        <div className={`safety-feed ${mobileView === "map" ? "safety-mobile-hidden" : ""}`}>
          <div className="safety-feed-head"><div><p className="safety-eyebrow">Last 24 hours</p><h2>Latest reports</h2></div><span className="safety-count">{filtered.length} {filtered.length === 1 ? "report" : "reports"}</span></div>
          {incidents.length > 0 && <div className="safety-scopes" role="group" aria-label="Filter reports by status">{(["all", "priority", "new", "verified"] as FeedScope[]).map(item => <button key={item} type="button" aria-pressed={scope === item} className={scope === item ? "selected" : ""} onClick={() => setScope(item)}>{item === "all" ? "All" : item.charAt(0).toUpperCase() + item.slice(1)}</button>)}</div>}
          {incidents.length > 0 && <div className="safety-tools"><label className="safety-search"><span className="safety-control-label">Search</span><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Area or keyword" aria-label="Search reports or areas" /></label><label className="safety-category"><span className="safety-control-label">Category</span><select value={category} onChange={event => setCategory(event.target.value as "all" | IncidentCategory)}>{filters.map(item => <option key={item} value={item}>{item === "all" ? "All categories" : categoryNames[item]}</option>)}</select></label></div>}
          {locationMessage && <p className="safety-location-message" role="status">{locationMessage} {nearbyOnly && <button onClick={() => { setNearbyOnly(false); setLocationMessage("") }}>Show all</button>}</p>}
          {error ? <div className="safety-empty" role="alert"><h3>Reports are unavailable</h3><p>{error}</p></div> : loading ? <div className="safety-empty"><p>Loading recent reports…</p></div> : filtered.length === 0 ? <div className="safety-empty"><h3>{incidents.length === 0 ? "No recent reports" : "No matching reports"}</h3><p>{incidents.length === 0 ? "No public reports have been shared in the last 24 hours. New reports will appear here." : "Try a different search or category, or show all areas."}</p>{incidents.length > 0 && <button type="button" className="safety-clear-button" onClick={() => { setSearch(""); setCategory("all"); setNearbyOnly(false); setLocationMessage("") }}>Clear filters</button>}</div> : <div className="safety-list">{filtered.map(incident => <button type="button" key={incident.id} className="safety-incident" onClick={() => selectIncident(incident.id)}><div className="safety-incident-top"><span className={`safety-severity severity-${incident.severity.toLowerCase()}`}>{incident.severity}</span><span>{timeLabel(incident.reportedAt)}</span></div><h3>{incident.title}</h3><p>{incident.summary}</p><div className="safety-incident-meta"><span>{categoryNames[incident.category]}</span><span>·</span><span>{incident.neighborhood}</span>{incident.locationPending && <span className="safety-private-location">Location withheld</span>}</div></button>)}</div>}
          <p className="safety-feed-note">Shows up to 150 public reports from the last 24 hours. This is not a complete history; some locations are hidden for privacy.</p>
        </div>
      </section>
    </main>
    <footer className="safety-footer"><span>PulseTrackr by PulseTrack</span><span>SOS, trusted contacts, and escorted walks are available in the iPhone app</span></footer>
    {showReport && <ReportDialog onClose={() => { setShowReport(false); if (location.search) navigate(location.pathname, { replace: true }) }} onCreated={id => navigate(`/incident/${encodeURIComponent(id)}`)} />}
  </div>
}
