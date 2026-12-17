# MTG文字起こし用の常駐 faster-whisper サーバー（transcribe.js の stdio エンジン）。
# 標準入力に 1行1要求 {"id": n, "file": "...wav"}、標準出力に 1行1応答 {"id": n, "text": "..."} を返す。
# モデルは起動時に1回だけ読み込む。録音・本文は外部へ送らず、ログにも出さない（標準エラーは捨てられる）。
# 設定は環境変数：MTG_WHISPER_MODEL（既定 large-v3-turbo の faster-whisper 変換版）、
# MTG_WHISPER_DEVICE（cpu / cuda / auto。既定 cpu）、MTG_WHISPER_COMPUTE（既定 int8）、
# MTG_WHISPER_THREADS（既定 0=自動）、MTG_WHISPER_LANGUAGE（既定 ja）、MTG_WHISPER_BEAM（既定 1）。
import json
import os
import sys

from faster_whisper import WhisperModel


def main():
    model = WhisperModel(
        os.environ.get("MTG_WHISPER_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo"),
        device=os.environ.get("MTG_WHISPER_DEVICE", "cpu"),
        compute_type=os.environ.get("MTG_WHISPER_COMPUTE", "int8"),
        cpu_threads=int(os.environ.get("MTG_WHISPER_THREADS", "0")),
    )
    language = os.environ.get("MTG_WHISPER_LANGUAGE", "ja")
    beam = int(os.environ.get("MTG_WHISPER_BEAM", "1"))
    out = sys.stdout
    for line in sys.stdin:
        try:
            req = json.loads(line)
            rid = req["id"]
        except Exception:
            continue
        try:
            segments, _info = model.transcribe(
                req["file"], language=language, vad_filter=True, beam_size=beam,
                condition_on_previous_text=False, without_timestamps=True,
            )
            text = "".join(s.text.strip() for s in segments)
            out.write(json.dumps({"id": rid, "text": text}, ensure_ascii=False) + "\n")
        except Exception as exc:  # 本文やパスは返さない。
            out.write(json.dumps({"id": rid, "error": type(exc).__name__}) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
