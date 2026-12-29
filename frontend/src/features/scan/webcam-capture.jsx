import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Camera, Loader2, UploadCloud } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'

/** What to say about a camera that did not start. */
function describeFailure(err) {
  if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
    return ['webcamBlocked', 'Camera access is blocked. Allow the camera for this site in your browser, or upload a file instead.']
  }
  if (err?.name === 'NotFoundError') {
    return ['webcamNotFound', 'No camera was found on this computer. Upload a file instead.']
  }
  return ['webcamFailed', 'The camera could not be started. Close any other app using it and try again, or upload a file instead.']
}

/** The computer's webcam, handing back one JPEG. Mount it only while in use. */
export function WebcamCapture({ onCapture, onClose, onUploadInstead, t }) {
  const videoRef = useRef(null)
  const [ready, setReady] = useState(false)
  const [failure, setFailure] = useState(null)

  useEffect(() => {
    let alive = true
    let stream = null
    const stop = (s) => s?.getTracks().forEach((track) => track.stop())

    const start = async () => {
      try {
        // Absent on an insecure page or a browser without camera support.
        if (!navigator.mediaDevices?.getUserMedia) {
          throw Object.assign(new Error('No camera support'), { name: 'NotFoundError' })
        }
        const opened = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
        })
        // Closed while the permission prompt was up: do not leave the light on.
        if (!alive) {
          stop(opened)
          return
        }
        stream = opened
        videoRef.current.srcObject = opened
        await videoRef.current.play()
      } catch (err) {
        if (alive) setFailure(describeFailure(err))
      }
    }
    start()

    return () => {
      alive = false
      stop(stream)
    }
  }, [])

  const capture = () => {
    const video = videoRef.current
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d').drawImage(video, 0, 0)
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setFailure(describeFailure())
          return
        }
        onCapture(new File([blob], `prescription-photo-${Date.now()}.jpg`, { type: 'image/jpeg' }))
      },
      'image/jpeg',
      0.92,
    )
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('takePhoto', 'Take a photo')}</DialogTitle>
          <DialogDescription>
            {t('webcamHint', 'Hold the prescription flat in front of your camera, then capture.')}
          </DialogDescription>
        </DialogHeader>

        {failure ? (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            {t(...failure)}
          </div>
        ) : (
          <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-slate-950">
            <video ref={videoRef} muted playsInline onLoadedData={() => setReady(true)} className="size-full object-contain" />
            {!ready && (
              <span className="absolute flex items-center gap-2 text-sm text-white">
                <Loader2 className="size-4 animate-spin" />
                {t('webcamStarting', 'Starting your camera…')}
              </span>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('cancel', 'Cancel')}</Button>
          {failure ? (
            <Button onClick={onUploadInstead}>
              <UploadCloud className="size-4" />
              {t('browseFile', 'Browse file')}
            </Button>
          ) : (
            <Button disabled={!ready} onClick={capture}>
              <Camera className="size-4" />
              {t('capturePhoto', 'Capture')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
