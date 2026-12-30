import { useQuery } from '@tanstack/react-query';
import { correspondentsApi } from './correspondents.api';
import { correspondentKeys } from './correspondents.keys';

export function useCorrespondents() {
  return useQuery({
    queryKey: correspondentKeys.all,
    queryFn: correspondentsApi.list,
    retry: false,
  });
}
