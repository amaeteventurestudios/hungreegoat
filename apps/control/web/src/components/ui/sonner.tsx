import { Toaster as Sonner, type ToasterProps } from 'sonner'

const Toaster = (props: ToasterProps) => (
  <Sonner
    position="bottom-center"
    toastOptions={{ classNames: { toast: '!bg-foreground !text-background !border-0 !font-sans', error: '!bg-[#c81e1e] !text-white' } }}
    {...props}
  />
)

export { Toaster }
