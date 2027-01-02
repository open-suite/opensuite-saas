// The call screen. Members and guests use the same view; a guest only types
// a name first. Media goes through the suite's own video engine.
import { useEffect, useRef, useState } from 'preact/hooks'
import { Room, RoomEvent, Track, createLocalTracks, createLocalVideoTrack } from 'livekit-client'
import { Mic, MicOff, Video, VideoOff, MonitorUp, PhoneOff, Link2, Users, Sparkles } from 'lucide-preact'
import './meet.css'
import * as backdrop from '../lib/backdrop.js'
import { BackdropTiles } from './backdrop.jsx'
import { user, toast, meetings, org } from '../lib/store.js'
import { navigate, back, backLabel, useBack } from '../lib/router.js'
import { get, post } from '../lib/api.js'
import { ask, inApp } from '../lib/android.js'
import { meetLink, whenMeetSaved } from '../lib/docs.js'
import { cx, copyText } from '../lib/util.js'
import { columns } from '../lib/call-grid.js'
import { Avatar, Button, Logo } from '../ui.jsx'

function VideoTile({ track, name, id, muted, speaking, mirror, screen, label }) {
  const ref = useRef()
  useEffect(() => {
    const el = ref.current
    if (!track || !el) return
    track.attach(el)
    return () => track.detach(el)
  }, [track])
  return (
    <div class={cx('tile', speaking && 'speaking', screen && 'screen')}>
      {track ? <video ref={ref} class={cx(mirror && 'mirror')} autoplay playsinline muted /> : <Avatar name={name} id={id} size={84} />}
      <div class="who">{muted && <MicOff size={13} />}<span class="ellipsis">{label || name}</span></div>
    </div>
  )
}

function gridStyle(n, size) {
  const cols = columns(n, size?.w, size?.h)
  const rows = Math.ceil(n / cols)
  return { gridTemplateColumns: `repeat(${cols}, minmax(0, ${n === 1 ? '1100px' : '1fr'}))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` }
}

// useSize is an element's size, kept current as it changes (a phone turned
// round, a window resized).
// It takes the element itself (a callback ref's state), as the stage is only
// there once the person has joined.
function useSize(el) {
  const [size, setSize] = useState(null)
  useEffect(() => {
    if (!el) return
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [el])
  return size
}

export default function RoomView({ code }) {
  const me = user.value
  // The person who made the room already knows it: no lookup, no waiting.
  const [info, setInfo] = useState(() => {
    const m = me && meetings.value.find((x) => x.code === code)
    return m ? { code, title: m.title, org: org.value?.name || '' } : null
  })
  const [missing, setMissing] = useState(false)
  const [phase, setPhase] = useState('lobby') // lobby | joined | left
  // The Android app keeps the microphone going while another app is in front.
  useEffect(() => {
    if (!inApp || phase !== 'joined') return
    ask('meeting', { on: true })
    return () => ask('meeting', { on: false })
  }, [phase])
  const [connected, setConnected] = useState(false) // in the room with our tracks published
  const [name, setName] = useState(me?.name || localStorage.getItem('os:guest-name') || '')
  const [mic, setMic] = useState(true)
  const [cam, setCam] = useState(true)
  const [preview, setPreview] = useState({ audio: null, video: null })
  const [, bump] = useState(0)
  const [note, setNote] = useState('')
  const [fx, setFx] = useState(false) // the background chooser is open
  const fxPanel = useRef()
  const [stage, setStage] = useState(null)
  const stageSize = useSize(stage)
  useBack(fx, () => setFx(false))
  useEffect(() => {
    if (!fx) return
    const away = (e) => !fxPanel.current?.contains(e.target) && !e.target.closest('[aria-label="Background"]') && setFx(false)
    addEventListener('pointerdown', away)
    return () => removeEventListener('pointerdown', away)
  }, [fx])
  const room = useRef(null)
  // Remote audio plays from elements kept outside the rendered tree, so it
  // survives every re-layout of the call screen.
  const audio = useRef(null)
  if (!audio.current) audio.current = document.createElement('div')
  useEffect(() => {
    document.body.append(audio.current)
    return () => audio.current.remove()
  }, [])
  const tracks = useRef(preview)
  tracks.current = preview
  const mounted = useRef(true)

  // Look the room up, unless it is our own.
  useEffect(() => {
    if (info) return
    let live = true
    get('/api/meet/' + code, { quiet: true })
      .then((i) => live && setInfo(i))
      .catch((e) => live && e.status === 404 && setMissing(true))
    return () => (live = false)
  }, [code])

  // Camera and microphone preview before joining (again after a Rejoin).
  const startPreview = () =>
    createLocalTracks({ audio: true, video: { resolution: { width: 1280, height: 720 } } })
      .then((list) => {
        if (!mounted.current) return list.forEach((t) => t.stop())
        const video = list.find((t) => t.kind === 'video') || null
        backdrop.apply(video) // the background chosen last time, before anyone sees the room
        if (video && !cam) video.mute()
        const a = list.find((t) => t.kind === 'audio') || null
        if (a && !mic) a.mute()
        setPreview({ audio: a, video })
      })
      .catch(() => {
        if (!mounted.current) return
        setMic(false)
        setCam(false)
        setNote('Camera and microphone are blocked. You can still join and listen.')
      })
  useEffect(() => {
    startPreview()
    return () => {
      mounted.current = false
      Object.values(tracks.current).forEach((t) => t?.stop())
      room.current?.disconnect()
    }
  }, [])

  // A member's join token is asked for while they are still in the lobby, so
  // Join now only has the connection left to make.
  const ticket = useRef(null)
  const askToken = () => whenMeetSaved(code).then(() => post(`/api/meet/${code}/join`, { name: name.trim() }, { quiet: true }))
  useEffect(() => {
    if (!me || !info || phase !== 'lobby' || ticket.current) return
    ticket.current = askToken()
    ticket.current.catch(() => (ticket.current = null))
  }, [!!info, phase])

  // join shows the call screen at once, with the person's own preview in
  // it; connecting and publishing happen behind.
  const join = (e) => {
    e?.preventDefault()
    if (!name.trim() || !info) return
    if (!me) localStorage.setItem('os:guest-name', name.trim())
    const r = new Room({ adaptiveStream: true, dynacast: true })
    room.current = r
    const refresh = () => bump((n) => n + 1)
    for (const ev of [
      RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed,
      RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished,
      RoomEvent.ActiveSpeakersChanged, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished,
    ]) r.on(ev, refresh)
    r.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) audio.current.append(track.attach())
    })
    r.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) track.detach().forEach((el) => el.remove())
    })
    // A camera first turned on during the call gets the chosen background too.
    r.on(RoomEvent.LocalTrackPublished, (pub) => {
      if (pub.source === Track.Source.Camera) backdrop.apply(pub.track)
    })
    r.on(RoomEvent.Reconnecting, () => setNote('Reconnecting…'))
    r.on(RoomEvent.Reconnected, () => setNote(''))
    r.on(RoomEvent.Disconnected, () => room.current === r && setPhase('left'))
    setNote('')
    setPhase('joined')
    connect(r)
  }
  const connect = async (r) => {
    try {
      const { token } = await (ticket.current || askToken())
      ticket.current = null
      if (room.current !== r) return
      await r.connect(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/lk`, token)
      await r.startAudio().catch(() => {})
      // The preview tracks go out as they are, muted or not.
      const { audio: a, video: v } = tracks.current
      if (a) await r.localParticipant.publishTrack(a)
      if (v) {
        await backdrop.settled(v) // never the real room while a chosen background is still starting
        await r.localParticipant.publishTrack(v)
      }
      if (room.current === r) setConnected(true)
    } catch (err) {
      ticket.current = null
      if (room.current !== r) return // left meanwhile
      room.current = null
      r.disconnect()
      toast(err.message || "Couldn't join the meeting.", 'error')
      setPhase('lobby')
    }
  }

  const toggleMic = async () => {
    const on = !mic
    setMic(on)
    if (connected) await room.current.localParticipant.setMicrophoneEnabled(on).catch(() => setMic(!on))
    else if (preview.audio) on ? preview.audio.unmute() : preview.audio.mute()
  }
  const toggleCam = async () => {
    const on = !cam
    setCam(on)
    if (connected) {
      const lp = room.current.localParticipant
      try {
        if (on && !lp.getTrackPublication(Track.Source.Camera) && backdrop.choice.value.kind !== 'none') {
          // A camera first turned on during the call: put the chosen
          // background on it before anyone receives a frame.
          const v = await createLocalVideoTrack({ resolution: { width: 1280, height: 720 } })
          await backdrop.apply(v)
          await lp.publishTrack(v)
        } else await lp.setCameraEnabled(on)
      } catch {
        setCam(!on)
      }
    } else if (preview.video) on ? preview.video.unmute() : preview.video.mute()
  }
  // Cancelling the browser's screen picker is not an error; anything else is.
  const toggleShare = async () => {
    const lp = room.current.localParticipant
    try {
      await lp.setScreenShareEnabled(!lp.isScreenShareEnabled)
    } catch (e) {
      if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') toast("Your screen couldn't be shared on this device.", 'error')
    }
    bump((n) => n + 1)
  }
  const leave = () => {
    const r = room.current
    room.current = null
    r?.disconnect()
    Object.values(tracks.current).forEach((t) => t?.stop())
    setPreview({ audio: null, video: null })
    setConnected(false)
    setFx(false)
    setPhase('left')
  }
  // Rejoin goes back to the lobby in place, with a fresh preview.
  const rejoin = () => {
    setPhase('lobby')
    startPreview()
  }
  const copy = async () => (await copyText(meetLink(code))) && toast('Link copied')

  if (missing) {
    return (
      <div class="call"><div class="lobby" style={{ gridTemplateColumns: 'minmax(0, 420px)' }}><div class="lobby-side">
        <Logo size={36} /><h1>This meeting doesn't exist</h1><p>Check the link, or ask the organiser for a new one.</p>
        {me && <Button onClick={() => navigate('/meet')}>Back to Meet</Button>}
      </div></div></div>
    )
  }
  if (phase === 'left') {
    return (
      <div class="call"><div class="lobby" style={{ gridTemplateColumns: 'minmax(0, 420px)' }}><div class="lobby-side">
        <Logo size={36} /><h1>You left the meeting</h1>
        <div class="row">
          <Button kind="primary" onClick={rejoin}>Rejoin</Button>
          {me && <Button onClick={() => back('/meet')}>{backLabel('Meet')}</Button>}
        </div>
      </div></div></div>
    )
  }

  if (phase !== 'joined') {
    return (
      <div class="call">
        <div class="call-top">
          {me
            ? <a href="/" class="call-home" aria-label="Home"><Logo size={26} /><span class="title">Open Suite</span></a>
            : <><Logo size={26} /><span class="title">Open Suite</span></>}
        </div>
        <div class="lobby">
          <div class="tile">
            {preview.video && cam ? <PreviewVideo track={preview.video} /> : <Avatar name={name || '?'} id={me?.id || name} size={96} />}
            <div class="controls">
              <button class={cx('cbtn', !mic && 'off')} onClick={toggleMic} aria-label={mic ? 'Mute microphone' : 'Unmute microphone'}>{mic ? <Mic size={20} /> : <MicOff size={20} />}</button>
              <button class={cx('cbtn', !cam && 'off')} onClick={toggleCam} aria-label={cam ? 'Turn camera off' : 'Turn camera on'}>{cam ? <Video size={20} /> : <VideoOff size={20} />}</button>
            </div>
          </div>
          <form class="lobby-side" onSubmit={join}>
            <h1>{info?.title || 'Ready to join?'}</h1>
            <p>{info ? `${info.org} · ${code}` : code}</p>
            {note && <p>{note}</p>}
            {!me && <input class="input" autofocus placeholder="Your name" value={name} maxlength={60} onInput={(e) => setName(e.target.value)} />}
            <div class="row">
              <Button kind="primary" class="btn-lg" type="submit" disabled={!name.trim() || !info}>Join now</Button>
              <Button class="btn-lg btn-ghost" icon={Link2} onClick={copy}>Copy link</Button>
            </div>
            {backdrop.supported && preview.video && cam && (
              <div class="fx-lobby">
                <span class="fx-label">Background</span>
                <BackdropTiles track={preview.video} />
              </div>
            )}
          </form>
        </div>
      </div>
    )
  }

  const r = room.current
  const lp = r.localParticipant
  const everyone = [lp, ...r.remoteParticipants.values()]
  const camOf = (p) => {
    const pub = p.getTrackPublication(Track.Source.Camera)
    return pub && !pub.isMuted && pub.track ? pub.track : null
  }
  const micOff = (p) => {
    const pub = p.getTrackPublication(Track.Source.Microphone)
    return !pub || pub.isMuted
  }
  // Until our camera is published, our own tile shows the preview track.
  const ownCam = camOf(lp) || (cam ? preview.video : null)
  const shares = everyone.map((p) => ({ p, pub: p.getTrackPublication(Track.Source.ScreenShare) })).filter((x) => x.pub?.track)
  const tiles = everyone.map((p) => (p === lp
    ? <VideoTile key="me" track={ownCam} name={name} id={me?.id || name} muted={!mic} speaking={p.isSpeaking} mirror label="You" />
    : <VideoTile key={p.identity} track={camOf(p)} name={p.name || 'Guest'} id={p.identity} muted={micOff(p)} speaking={p.isSpeaking} />
  ))
  return (
    <div class="call">
      <div class="call-top">
        <Logo size={26} />
        <span class="title ellipsis">{info?.title || 'Meeting'}</span>
        <span class="code">{code}</span>
        <span class="grow" />
        <span class="row muted"><Users size={16} />{everyone.length}</span>
      </div>
      {note && <div class="call-note">{note}</div>}
      <div class="stage" ref={setStage}>
        {shares.length > 0 ? (
          <>
            <div class="grid" style={gridStyle(1)}>
              <VideoTile screen track={shares[0].pub.track} name={shares[0].p.name} label={`${shares[0].p === lp ? 'You are' : shares[0].p.name + ' is'} presenting`} />
            </div>
            <div class="strip">{tiles}</div>
          </>
        ) : (
          <div class="grid" style={gridStyle(tiles.length, stageSize)}>{tiles}</div>
        )}
      </div>
      {fx && (
        <div class="fx-panel" ref={fxPanel}>
          <span class="fx-label">Background</span>
          {ownCam
            ? <BackdropTiles track={ownCam} />
            : <p class="fx-note">Turn your camera on to choose a background.</p>}
        </div>
      )}
      <div class="call-bar">
        <button class={cx('cbtn', !mic && 'off')} onClick={toggleMic} aria-label={mic ? 'Mute' : 'Unmute'} title={mic ? 'Mute' : 'Unmute'}>{mic ? <Mic size={20} /> : <MicOff size={20} />}</button>
        <button class={cx('cbtn', !cam && 'off')} onClick={toggleCam} aria-label={cam ? 'Camera off' : 'Camera on'} title={cam ? 'Camera off' : 'Camera on'}>{cam ? <Video size={20} /> : <VideoOff size={20} />}</button>
        {backdrop.supported && (
          <button class={cx('cbtn', (fx || backdrop.choice.value.kind !== 'none') && 'on')} onClick={() => setFx(!fx)} aria-label="Background" title="Background" aria-expanded={fx}><Sparkles size={20} /></button>
        )}
        <button class={cx('cbtn', lp.isScreenShareEnabled && 'on')} onClick={toggleShare} disabled={!connected} aria-label="Present your screen" title="Present your screen"><MonitorUp size={20} /></button>
        <button class="cbtn" onClick={copy} aria-label="Copy invite link" title="Copy invite link"><Link2 size={20} /></button>
        <button class="cbtn leave" onClick={leave} aria-label="Leave" title="Leave"><PhoneOff size={20} /></button>
      </div>
    </div>
  )
}

// prewarm (run at idle when this chunk loads) fetches the scene pictures, so
// the lobby's background tiles are drawn with it.
export function prewarm() {
  if (backdrop.supported) for (const s of backdrop.scenes) new Image().src = s.url
}

function PreviewVideo({ track }) {
  const ref = useRef()
  useEffect(() => {
    // Kept, as the ref is empty by the time of the clean-up, and detach()
    // without an element takes the picture from every tile, the call's too.
    const el = ref.current
    track.attach(el)
    return () => track.detach(el)
  }, [track])
  return <video ref={ref} class="mirror" autoplay playsinline muted />
}
