#!/usr/bin/env python3
import gi
import json
import sys
import threading

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")

from gi.repository import Gst, GstWebRTC, GstSdp, GLib

Gst.init(None)

SELFTEST = "--selftest" in sys.argv
loop = GLib.MainLoop()

pipeline = Gst.Pipeline.new("blink-receiver")
webrtc = Gst.ElementFactory.make("webrtcbin", "webrtc")

if pipeline is None or webrtc is None:
    raise RuntimeError("WebRTC konnte nicht initialisiert werden")

pipeline.add(webrtc)

state = {
    "offer": None,
    "local": False,
    "candidates": 0,
    "remote": False,
    "pads": 0,
    "error": False,
}


_output_lock = threading.Lock()


def emit(event, **data):
    if not SELFTEST:
        with _output_lock:
            payload = json.dumps({
                "event": event,
                **data
            })
            print(payload, flush=True)


def diagnostic(message):
    print(message, file=sys.stderr, flush=True)


def on_ice_candidate(element, index, candidate):
    state["candidates"] += 1
    emit(
        "ice",
        mlineindex=int(index),
        ice=candidate
    )


media_lock = threading.Lock()

media_counts = {
    "audio_rtp": 0,
    "video_rtp": 0,
    "h264_rtp": 0,
    "decoded_frames": 0,
    "decode_setup_errors": 0
}

def count_media(pad, info):

    try:

        caps = pad.get_current_caps()

        if caps is None or caps.get_size() == 0:
            return Gst.PadProbeReturn.OK

        structure = caps.get_structure(0)

        if structure.get_name() != "application/x-rtp":
            return Gst.PadProbeReturn.OK

        media = structure.get_string("media")
        encoding = (
            structure.get_string("encoding-name") or ""
        ).upper()

        if info.type & Gst.PadProbeType.BUFFER_LIST:

            buffers = info.get_buffer_list()
            count = buffers.length() if buffers else 0

        elif info.type & Gst.PadProbeType.BUFFER:

            count = 1 if info.get_buffer() else 0

        else:

            count = 0

        with media_lock:

            if media == "audio":

                media_counts["audio_rtp"] += count

            elif media == "video":

                media_counts["video_rtp"] += count

                if encoding == "H264":

                    media_counts["h264_rtp"] += count

    except Exception:

        emit("media_probe_error")

    return Gst.PadProbeReturn.OK


def report_media():

    with media_lock:
        counts = dict(media_counts)

    ice = webrtc.get_property(
        "ice-connection-state"
    )

    connection = webrtc.get_property(
        "connection-state"
    )

    emit(
        "media_stats",
        ice_state=getattr(ice, "value_nick", "unknown"),
        connection_state=getattr(
            connection, "value_nick", "unknown"
        ),
        **counts
    )

    return True


def on_datachannel_open(*args):

    emit("datachannel_open")


def on_decoded_frame(sink, buffer, pad):

    if buffer is None or buffer.get_size() <= 0:
        return

    caps = pad.get_current_caps()

    if caps is None or caps.get_size() == 0:
        return

    if caps.get_structure(0).get_name() != "video/x-raw":
        return

    with media_lock:
        media_counts["decoded_frames"] += 1


def attach_h264_decoder(pad):

    factories = [
        "queue",
        "rtph264depay",
        "h264parse",
        "avdec_h264",
        "fakesink"
    ]

    elements = []

    for factory in factories:

        element = Gst.ElementFactory.make(factory, None)

        if element is None:
            raise RuntimeError("DECODER_ELEMENT_MISSING")

        elements.append(element)

    video_queue, depay, parser, decoder, sink = elements

    sink.set_property("sync", False)
    sink.set_property("async", False)
    sink.set_property("signal-handoffs", True)

    sink.connect("handoff", on_decoded_frame)

    for element in elements:
        pipeline.add(element)

    for first, second in zip(elements, elements[1:]):

        if not first.link(second):
            raise RuntimeError("DECODER_LINK_FAILED")

    queue_sink = video_queue.get_static_pad("sink")

    queue_sink.add_probe(
        Gst.PadProbeType.BUFFER |
        Gst.PadProbeType.BUFFER_LIST,
        count_media
    )

    for element in reversed(elements):

        if not element.sync_state_with_parent():
            raise RuntimeError("DECODER_STATE_FAILED")

    if pad.link(queue_sink) != Gst.PadLinkReturn.OK:
        raise RuntimeError("DECODER_PAD_LINK_FAILED")



def attach_h264_hls(pad, directory):

    import os
    from pathlib import Path

    target = Path(directory)

    if (
        not target.is_absolute()
        or not target.is_dir()
        or target.resolve(strict=True) != target
    ):
        raise RuntimeError("HLS_DIRECTORY_INVALID")

    info = target.stat()

    if (
        info.st_uid != os.getuid()
        or info.st_mode & 0o077
        or any(target.iterdir())
    ):
        raise RuntimeError("HLS_DIRECTORY_NOT_PRIVATE")

    factories = [
        "queue",
        "rtph264depay",
        "h264parse",
        "capsfilter",
        "hlssink2"
    ]

    elements = []

    for factory in factories:

        element = Gst.ElementFactory.make(
            factory, None
        )

        if element is None:
            raise RuntimeError("HLS_ELEMENT_MISSING")

        elements.append(element)

    video_queue, depay, parser, capsfilter, hls = elements

    parser.set_property("config-interval", -1)

    capsfilter.set_property(
        "caps",
        Gst.Caps.from_string(
            "video/x-h264,"
            "stream-format=byte-stream,"
            "alignment=au"
        )
    )

    hls.set_property(
        "location",
        str(target / "segment%05d.ts")
    )

    hls.set_property(
        "playlist-location",
        str(target / "index.m3u8")
    )

    hls.set_property("target-duration", 2)
    hls.set_property("playlist-length", 3)
    hls.set_property("max-files", 5)

    # Keine zusaetzlichen Keyframe-Anforderungen.
    # Segmentierung an vorhandenen Schluesselbildern.

    hls.set_property(
        "send-keyframe-requests", False
    )

    for element in elements:
        pipeline.add(element)

    chain = elements[:-1]

    for first, second in zip(chain, chain[1:]):

        if not first.link(second):
            raise RuntimeError("HLS_LINK_FAILED")

    video_sink = hls.request_pad_simple("video")

    if video_sink is None:
        raise RuntimeError("HLS_VIDEO_PAD_MISSING")

    if (
        capsfilter.get_static_pad("src").link(video_sink)
        != Gst.PadLinkReturn.OK
    ):
        raise RuntimeError("HLS_VIDEO_LINK_FAILED")

    queue_sink = video_queue.get_static_pad("sink")

    queue_sink.add_probe(
        Gst.PadProbeType.BUFFER |
        Gst.PadProbeType.BUFFER_LIST,
        count_media
    )

    for element in reversed(elements):

        if not element.sync_state_with_parent():
            raise RuntimeError("HLS_STATE_FAILED")

    if pad.link(queue_sink) != Gst.PadLinkReturn.OK:
        raise RuntimeError("HLS_INPUT_LINK_FAILED")


def on_pad_added(element, pad):

    caps = pad.get_current_caps()

    if caps is None:
        caps = pad.query_caps(None)

    is_h264 = False

    if caps is not None and caps.get_size() == 1:

        structure = caps.get_structure(0)

        is_h264 = (
            structure.get_name() == "application/x-rtp"
            and structure.get_string("media") == "video"
            and (
                structure.get_string("encoding-name") or ""
            ).upper() == "H264"
        )

    if not is_h264:

        return on_original_pad_added(element, pad)

    try:

        from os import environ
        hls_dir = environ.get("DUNLIN_HLS_DIR")

        if hls_dir:
            attach_h264_hls(pad, hls_dir)
        else:
            attach_h264_decoder(pad)

        state["pads"] += 1

        emit("media_pad", count=state["pads"])

        if hls_dir:
            emit("h264_hls_ready")
        else:
            emit("h264_decoder_ready")

    except Exception:

        with media_lock:
            media_counts["decode_setup_errors"] += 1

        state["error"] = True

        emit("h264_decoder_setup_error")

        GLib.idle_add(loop.quit)


def on_original_pad_added(element, pad):
    state["pads"] += 1
    diagnostic("Eingehender Medien-Pad erkannt")

    sink = Gst.ElementFactory.make("fakesink", None)
    if sink is None:
        diagnostic("FEHLER: fakesink fehlt")
        state["error"] = True
        return

    sink.set_property("sync", False)
    pipeline.add(sink)
    sink.sync_state_with_parent()

    sink.get_static_pad("sink").add_probe(
        Gst.PadProbeType.BUFFER |
        Gst.PadProbeType.BUFFER_LIST,
        count_media
    )

    result = pad.link(sink.get_static_pad("sink"))

    if result != Gst.PadLinkReturn.OK:
        diagnostic("Medien-Pad konnte nicht verbunden werden")
        state["error"] = True
    else:
        emit("media_pad", count=state["pads"])


def on_local_set(promise, *args):
    def complete():
        local = (
            webrtc.get_property("current-local-description")
            or webrtc.get_property("pending-local-description")
        )

        state["local"] = local is not None

        if state["local"] and state["offer"]:
            diagnostic("Lokale SDP-Beschreibung: OK")
            import time

            deadline = time.monotonic() + 12.0

            def wait_for_ice():

                gathering = webrtc.get_property(
                    "ice-gathering-state"
                )

                if gathering == GstWebRTC.WebRTCICEGatheringState.COMPLETE:

                    updated = (
                        webrtc.get_property("current-local-description")
                        or webrtc.get_property("pending-local-description")
                    )

                    if updated is None:

                        state["error"] = True
                        diagnostic("ICE_LOCAL_SDP_MISSING")
                        loop.quit()
                        return False

                    state["offer"] = updated.sdp.as_text()

                    emit("offer", sdp=state["offer"])

                    return False

                if time.monotonic() >= deadline:

                    state["error"] = True
                    diagnostic("ICE_GATHERING_TIMEOUT")
                    loop.quit()
                    return False

                return True

            GLib.timeout_add(100, wait_for_ice)
        else:
            diagnostic("FEHLER: Lokale SDP fehlt")
            state["error"] = True

        return False

    GLib.idle_add(complete)


def on_offer(promise, *args):
    try:
        reply = promise.get_reply()
        offer = reply.get_value("offer")

        if offer is None:
            raise RuntimeError("Kein SDP-Angebot")

        state["offer"] = offer.sdp.as_text()

        local_promise = Gst.Promise.new_with_change_func(
            on_local_set, None, None
        )

        webrtc.emit(
            "set-local-description",
            offer,
            local_promise
        )

    except Exception as exc:
        diagnostic("OFFER-FEHLER: " + repr(exc))
        state["error"] = True


def classify_remote_error(error):

    value = str(error).lower()

    categories = (
        ("BUNDLE", ("bundle",)),
        ("MEDIA_ORDER", ("m-line", "mline", "media section")),
        ("DIRECTION", ("direction", "recvonly", "sendonly")),
        ("FINGERPRINT", ("fingerprint",)),
        ("DTLS", ("dtls",)),
        ("ICE", ("ice-", "ice ", "candidate")),
        ("CODEC", ("codec", "payload type", "rtpmap")),
        ("TRANSCEIVER", ("transceiver",)),
        ("SDP", ("sdp",)),
        ("PROMISE", ("promise",)),
        ("TYPE", ("nonetype", "attribute", "encode"))
    )

    for label, terms in categories:

        if any(term in value for term in terms):
            return label

    return "OTHER"


def classify_media_order_detail(error):

    value = str(error).lower()

    if "same number of m-lines" in value:
        return "M_LINE_COUNT_MISMATCH"

    if "m=lines removed" in value:
        return "M_LINES_REMOVED"

    if "locked" in value and (
        "mline" in value or "m-line" in value
    ):
        return "LOCKED_M_LINE"

    if "m-line" in value or "mline" in value:
        return "M_LINE_MISMATCH"

    return "OTHER_MEDIA_ERROR"


def set_answer(sdp_text):
    emit("remote_sdp_trace", phase="input")
    try:
        result, sdp = GstSdp.SDPMessage.new()

        if result != GstSdp.SDPResult.OK:
            raise RuntimeError("SDPMessage fehlgeschlagen")

        result = GstSdp.sdp_message_parse_buffer(
            sdp_text.encode("utf-8"),
            sdp
        )

        if result != GstSdp.SDPResult.OK:
            raise RuntimeError("SDP-Antwort ist ungültig")

        answer = GstWebRTC.WebRTCSessionDescription.new(
            GstWebRTC.WebRTCSDPType.ANSWER,
            sdp
        )

        def on_remote_set(promise, *args):
            def complete():
                try:
                    emit("remote_sdp_trace", phase="callback")

                    result = promise.wait()

                    if result != Gst.PromiseResult.REPLIED:
                        raise RuntimeError(
                            "Remote-SDP-Promise: " + str(result)
                        )

                    reply = promise.get_reply()

                    if reply is not None:
                        error = reply.get_value("error")
                        if error is not None:
                            raise RuntimeError(str(error))

                    remote = (
                        webrtc.get_property(
                            "current-remote-description"
                        )
                        or webrtc.get_property(
                            "pending-remote-description"
                        )
                    )

                    if remote is None:
                        raise RuntimeError(
                            "Remote-SDP nicht uebernommen"
                        )

                    state["remote"] = True
                    emit("remote_sdp_trace", phase="accepted")

                    diagnostic("Remote-SDP bestaetigt")
                    emit("answer_received")

                except Exception as exc:
                    state["error"] = True
                    emit("media_order_detail", detail=classify_media_order_detail(exc))
                    emit("remote_sdp_trace", phase="callback_error", category=classify_remote_error(exc))
                    diagnostic(
                        "REMOTE-SDP-FEHLER: " + repr(exc)
                    )
                    emit(
                        "answer_error",
                        error=str(exc)
                    )

                return False

            GLib.idle_add(complete)

        promise = Gst.Promise.new_with_change_func(
            on_remote_set, None, None
        )

        webrtc.emit(
            "set-remote-description",
            answer,
            promise
        )

        emit("remote_sdp_trace", phase="submitted")

        diagnostic("Remote-SDP zur Pruefung uebergeben")

    except Exception as exc:
        emit(
            "remote_sdp_trace",
            phase="setup_error",
            category=classify_remote_error(exc)
        )

        diagnostic("ANSWER-FEHLER: " + repr(exc))
        state["error"] = True


def handle_message(message):
    try:
        kind = message.get("type")

        if kind == "answer":
            set_answer(message["sdp"])

        elif kind == "ice":
            webrtc.emit(
                "add-ice-candidate",
                int(message["mlineindex"]),
                message["ice"]
            )

        elif kind == "stop":
            loop.quit()

        else:
            diagnostic("Unbekannter Nachrichtentyp")

    except Exception as exc:
        diagnostic("NACHRICHTEN-FEHLER: " + repr(exc))
        state["error"] = True

    return False


def read_stdin():
    for line in sys.stdin:
        try:
            message = json.loads(line)
            GLib.idle_add(handle_message, message)
        except Exception as exc:
            emit("remote_sdp_trace", phase="json_error")

            diagnostic("JSON-FEHLER: " + repr(exc))

    GLib.idle_add(loop.quit)


def on_bus_message(bus, message):
    if message.type == Gst.MessageType.ERROR:
        error, debug = message.parse_error()
        emit(
            "remote_sdp_trace",
            phase="bus_error",
            category=classify_remote_error(error.message)
        )

        diagnostic("GSTREAMER-FEHLER: " + error.message)
        diagnostic("DEBUG: " + str(debug))
        state["error"] = True
        loop.quit()


data_channel = None

def start():
    promise = Gst.Promise.new_with_change_func(
        on_offer, None, None
    )

    webrtc.emit("create-offer", None, promise)
    return False


def finish_selftest():
    loop.quit()
    return False


webrtc.set_property(
    "bundle-policy",
    GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
)

audio_caps = Gst.Caps.from_string(
    "application/x-rtp,"
    "media=(string)audio,"
    "encoding-name=(string)OPUS,"
    "clock-rate=(int)48000,"
    "payload=(int)111"
)

audio_transceiver = webrtc.emit(
    "add-transceiver",
    GstWebRTC.WebRTCRTPTransceiverDirection.SENDRECV,
    audio_caps
)

assert audio_transceiver is not None

caps = Gst.Caps.from_string(
    "application/x-rtp,"
    "media=(string)video,"
    "encoding-name=(string)H264,"
    "clock-rate=(int)90000,"
    "payload=(int)96"
)

transceiver = webrtc.emit(
    "add-transceiver",
    GstWebRTC.WebRTCRTPTransceiverDirection.RECVONLY,
    caps
)

assert transceiver is not None

webrtc.connect("on-ice-candidate", on_ice_candidate)
webrtc.connect("pad-added", on_pad_added)

bus = pipeline.get_bus()
bus.add_signal_watch()
bus.connect("message", on_bus_message)

try:
    result = pipeline.set_state(Gst.State.PLAYING)

    if result == Gst.StateChangeReturn.FAILURE:
        raise RuntimeError("Pipeline startet nicht")

    GLib.idle_add(start)

    GLib.timeout_add(250, report_media)

    if SELFTEST:
        GLib.timeout_add_seconds(6, finish_selftest)
    else:
        thread = threading.Thread(
            target=read_stdin,
            daemon=True
        )
        thread.start()

    loop.run()

finally:
    pipeline.set_state(Gst.State.NULL)
    bus.remove_signal_watch()

if SELFTEST:
    print()
    print("===== WEBRTC-PROTOTYP SELBSTTEST =====")
    print("SDP erzeugt:", bool(state["offer"]))
    print("Lokale SDP:", state["local"])
    print("ICE-Kandidaten:", state["candidates"])
    print("Fehler:", state["error"])

    success = (
        bool(state["offer"])
        and state["local"]
        and not state["error"]
    )

    print(
        "ERGEBNIS:",
        "ERFOLGREICH" if success else "FEHLER"
    )

    sys.exit(0 if success else 1)
