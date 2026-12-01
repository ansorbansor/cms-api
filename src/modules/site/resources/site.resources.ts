import { Site } from 'src/entities/site.entity';

export const SiteResource = (site: Site): any => {
  const projectNames = Array.isArray(site.sitePO)
    ? Array.from(new Set(site.sitePO.map((po) => po.project?.name).filter(Boolean)))
    : [];

  return {
    id: site.id,
    name: site.name,
    code: site.code,
    project_name: projectNames.join(', ') || null,
  };
};
