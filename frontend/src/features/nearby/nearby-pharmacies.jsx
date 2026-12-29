import { useEffect, useState } from 'react'
import { Loader2, MapPin, Phone, ShieldCheck } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { ConfidenceBadge } from '@/components/shared/status'
import { EmptyState } from '@/components/shared/states'
import { AVAILABILITY, pharmacyDirectionsHref, telHref } from '@/lib/availability'
import { DEFAULT_RADIUS_KM, formatDistanceKm, userLocationParams } from '@/lib/user-location'
import { listNearbyPharmacies } from '@/services/user-api'
import { useLanguage } from '@/providers/language-provider'

/** Two rows on desktop; the rest are one click away. */
const INITIAL_COUNT = 6

/**
 * The other bands read "Out of stock", which is true of one medicine and not of
 * a whole pharmacy, so a card for a pharmacy leaves that sentence out.
 */
const SUMMARISED = new Set(['high', 'moderate'])

/**
 * Verified pharmacies within the default radius of the patient.
 *
 * "Nearby" needs somewhere to be near. With no location the section asks for
 * one instead of listing the whole network, which is how a pharmacy in another
 * state was once shown here with no distance.
 */
export function NearbyPharmacies({ location, onSetLocation }) {
  const { t } = useLanguage()
  const [rows, setRows] = useState(null) // null while loading
  const [failed, setFailed] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!location) return
    let alive = true
    setRows(null)
    setFailed(false)
    setShowAll(false)
    listNearbyPharmacies(userLocationParams())
      .then((found) => alive && setRows(found ?? []))
      .catch(() => alive && setFailed(true))
    return () => { alive = false }
  }, [location, attempt])

  if (!location) {
    return (
      <EmptyState
        icon={MapPin}
        title={t('setLocationForNearby', 'Set your location to see nearby pharmacies')}
        action={<Button onClick={onSetLocation}>{t('setLocation', 'Set location')}</Button>}
        className="py-10"
      />
    )
  }

  if (failed) {
    return (
      <EmptyState
        icon={MapPin}
        title={t('nearbyLoadFailed', 'Nearby pharmacies could not be loaded')}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>{t('retry', 'Retry')}</Button>
            <Button variant="outline" onClick={onSetLocation}>{t('changeLocation', 'Change location')}</Button>
          </div>
        }
        className="py-10"
      />
    )
  }

  if (!rows) {
    return (
      <div className="flex justify-center py-10" role="status" aria-label={t('nearbyVerifiedPharmacies', 'NEARBY VERIFIED PHARMACIES')}>
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (rows.length === 0) {
    return (
      <EmptyState
        icon={MapPin}
        title={t('noPharmaciesNearby', 'No verified pharmacies nearby')}
        description={t(
          'noPharmaciesNearbyDesc',
          'There are no verified pharmacies within {km} km of your location. Try a different location.',
          { km: DEFAULT_RADIUS_KM },
        )}
        action={<Button variant="outline" onClick={onSetLocation}>{t('changeLocation', 'Change location')}</Button>}
        className="py-10"
      />
    )
  }

  const visible = showAll ? rows : rows.slice(0, INITIAL_COUNT)

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {visible.map((p) => (
          <Card key={p.id} className="flex flex-col justify-between p-5">
            <div className="flex flex-col gap-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="flex items-center gap-1.5 text-base font-bold text-foreground">
                    <ShieldCheck className="size-4 shrink-0 text-teal" />
                    {p.name}
                  </span>
                  <span className="text-xs text-muted-foreground">{p.address}</span>
                </div>
                <Badge variant={p.open ? 'success' : 'secondary'} size="sm" className="shrink-0">
                  {p.open ? t('openNow', 'Open now') : t('closed', 'Closed')}
                </Badge>
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/40 p-3.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">{t('availability', 'Availability')}</span>
                  <ConfidenceBadge level={p.confidence} size="sm" />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">{t('distance', 'Distance')}</span>
                  <span className="font-semibold text-foreground tabular">
                    {p.distance == null
                      ? t('distanceUnavailable', 'Distance unavailable')
                      : formatDistanceKm(p.distance, p.approximate)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">{t('lastConfirmed', 'Last confirmed')}</span>
                  <span className="font-semibold text-foreground">{p.updated}</span>
                </div>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {SUMMARISED.has(p.confidence) && `${AVAILABILITY[p.confidence].plain}. `}
                Confirm with the pharmacy before visiting.
              </p>
            </div>

            <div className="mt-4 flex gap-2 border-t border-border pt-4">
              {/* No number on record: no button, rather than one that dials nothing. */}
              {p.phone && (
                <Button variant="outline" className="flex-1" asChild>
                  <a href={telHref(p.phone)}><Phone className="size-4" />{t('call', 'Call')}</a>
                </Button>
              )}
              <Button className="flex-1" asChild>
                <a href={pharmacyDirectionsHref(p)} target="_blank" rel="noopener noreferrer">
                  <MapPin className="size-4" />{t('directions', 'Directions')}
                </a>
              </Button>
            </div>
          </Card>
        ))}
      </div>
      {rows.length > visible.length && (
        <Button variant="outline" className="self-center" onClick={() => setShowAll(true)}>
          {t('showAll', 'Show all')} ({rows.length})
        </Button>
      )}
    </div>
  )
}
