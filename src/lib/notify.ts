import { toast } from '@/components/ui/toast';

export const notify = {
  success(message: string) {
    toast.add({ title: message, type: 'success' });
  },
  info(message: string) {
    toast.add({ title: message, type: 'info' });
  },
  warning(message: string) {
    toast.add({ title: message, type: 'warning' });
  },
  error(message: string) {
    toast.add({ title: message, type: 'error', priority: 'high' });
  },
};
