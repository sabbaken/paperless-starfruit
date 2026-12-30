import type { CorrespondentView } from '@paperless-starfruit/shared';
import { http } from '@/api/http';

export const correspondentsApi = {
  list: () => http.get<CorrespondentView[]>('/correspondents'),
};
