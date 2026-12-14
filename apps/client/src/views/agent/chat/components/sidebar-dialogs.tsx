import { Button } from '@cogito/design/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cogito/design/components/dialog'
import { Input } from '@cogito/design/components/input'

interface SidebarRenameDialogProps {
  open: boolean
  value: string
  onValueChange: (value: string) => void
  onClose: () => void
  onConfirm: () => void
}

function SidebarRenameDialog(props: SidebarRenameDialogProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={function (open) {
        if (!open) props.onClose()
      }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>重命名会话</DialogTitle>
          <DialogDescription className="sr-only">修改会话标题</DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          value={props.value}
          onChange={function (event) {
            props.onValueChange(event.target.value)
          }}
          onKeyDown={function (event) {
            if (event.key === 'Enter') props.onConfirm()
          }}
        />
        <DialogFooter>
          <Button
            variant="outline"
            onClick={props.onClose}>
            取消
          </Button>
          <Button onClick={props.onConfirm}>确定</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { SidebarRenameDialog }
