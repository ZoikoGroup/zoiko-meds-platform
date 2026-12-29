import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { useLanguage } from '@/providers/language-provider'

/** Asks before signing out, so an accidental click does not end the session. */
export function SignOutDialog({ open, onOpenChange, onConfirm }) {
  const { t } = useLanguage()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{t('signOutConfirm', 'Are you sure you want to sign out?')}</DialogTitle>
          <DialogDescription>
            {t('signOutConfirmDesc', 'You will need to sign in again to use your account.')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('cancel', 'Cancel')}</Button>
          <Button variant="destructive" onClick={onConfirm}>{t('signOut', 'Sign Out')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
