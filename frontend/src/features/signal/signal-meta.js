// Shared presentation metadata for ZoikoSignal™. Maps medicine-availability
// statuses and notification types to their icon, colour tone, and label so the
// page, home widget, and cards all render them identically. Tones align with
// the shared <StatusBadge> tones (good/warning/serious/critical/neutral).
import {
  TrendingDown,
  PackageCheck,
  AlertTriangle,
  MapPin,
  ShieldAlert,
  Siren,
  CheckCircle2,
  MinusCircle,
  Store,
} from 'lucide-react'

// Saved-medicine availability status.
//
// Every band here is scoped to the patient's own search radius — the API bands
// a saved medicine on the signals within reach of them, not on every signal in
// the network — so "None Nearby" is the honest name for the empty case. Called
// "Out of Stock" it read as a claim about the medicine itself, which is not
// what the platform knows: the shelf may be full two states away.
//
// `running-low` is the API's name for the band a pharmacy sets by marking a
// medicine Out of stock, so that is what it reads as here.
export const STATUS_META = {
  available: { label: 'Available', tone: 'good', dot: 'bg-success', icon: CheckCircle2 },
  limited: { label: 'Limited Stock', tone: 'warning', dot: 'bg-warning', icon: AlertTriangle },
  'running-low': { label: 'Out of Stock', tone: 'critical', dot: 'bg-danger', icon: TrendingDown },
  'out-of-stock': { label: 'None Nearby', tone: 'neutral', dot: 'bg-muted-foreground', icon: MinusCircle },
}

// Notification / alert types.
export const NOTIF_META = {
  'running-low': {
    label: 'Out of Stock',
    icon: TrendingDown,
    tone: 'critical',
    chip: 'bg-danger/10 text-danger',
    text: 'text-danger',
    dot: 'bg-danger',
  },
  'back-in-stock': {
    label: 'Back in Stock',
    icon: PackageCheck,
    tone: 'good',
    chip: 'bg-success/10 text-success',
    text: 'text-success',
    dot: 'bg-success',
  },
  limited: {
    label: 'Limited Availability',
    icon: AlertTriangle,
    tone: 'warning',
    chip: 'bg-warning/12 text-warning',
    text: 'text-warning',
    dot: 'bg-warning',
  },
  'nearby-restock': {
    label: 'Nearby Restock',
    icon: MapPin,
    tone: 'serious',
    chip: 'bg-info/10 text-info',
    text: 'text-info',
    dot: 'bg-info',
  },
  recall: {
    label: 'Medicine Recall',
    icon: ShieldAlert,
    tone: 'critical',
    chip: 'bg-danger/10 text-danger',
    text: 'text-danger',
    dot: 'bg-danger',
  },
  safety: {
    label: 'Safety Advisory',
    icon: Siren,
    tone: 'serious',
    chip: 'bg-info/10 text-info',
    text: 'text-info',
    dot: 'bg-info',
  },
  // A pharmacy answered the patient's confirmation request. Without this entry
  // the row fell back to the red "Out of Stock" style.
  confirmation: {
    label: 'Pharmacy Reply',
    icon: Store,
    tone: 'serious',
    chip: 'bg-info/10 text-info',
    text: 'text-info',
    dot: 'bg-info',
  },
}

// Medicine priority (High / Medium / Low).
export const PRIORITY_META = {
  high: { label: 'High priority', variant: 'danger' },
  medium: { label: 'Medium priority', variant: 'warning' },
  low: { label: 'Low priority', variant: 'secondary' },
}

// Filter tabs for the notification feed.
export const NOTIF_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  { key: 'running-low', label: 'Out of Stock' },
  { key: 'back-in-stock', label: 'Back in Stock' },
  { key: 'safety', label: 'Safety Alerts' },
]

// Notification preference toggles, grouped for the settings card.
export const SETTING_GROUPS = [
  {
    heading: 'Availability alerts',
    items: [
      { key: 'runningLow', title: 'Out of stock', desc: 'Notify me when a saved medicine is out of stock or limited near me.' },
      { key: 'backInStock', title: 'Back in stock', desc: 'Notify me when a saved medicine is available again.' },
      { key: 'nearbyRestock', title: 'Nearby restock', desc: 'Notify me when a nearby pharmacy receives new stock.' },
    ],
  },
  {
    heading: 'Safety',
    items: [
      { key: 'recall', title: 'Medicine recall alerts', desc: 'Manufacturer or regulator recall notices for medicines you follow.' },
      { key: 'safety', title: 'Government safety alerts', desc: 'National health advisories for your saved medicine classes.' },
    ],
  },
  {
    heading: 'Channels',
    items: [
      { key: 'push', title: 'Push notifications', desc: 'Receive alerts on this device.' },
      { key: 'email', title: 'Email notifications', desc: 'Receive a summary by email.' },
      { key: 'sms', title: 'SMS notifications', desc: 'Receive urgent alerts by text message.' },
    ],
  },
]
