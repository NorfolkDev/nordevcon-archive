// Archive build: Airtable's legacy API keys no longer work, so serve the
// records that were captured from the live 2020 site's __NEXT_DATA__.
import data from "../airtable-2020.json";

const table = (name) => Promise.resolve({ data: { records: data[name] } });

export const getSpeakers = () => table("Speakers");
export const getSchedule = () => table("Schedule");
export const getSponsors = () => table("Sponsors");
