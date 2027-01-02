/**
 * Offline silnik odmiany polskich nazw przystanków i popularnych POI
 * dla głosowej nawigacji Kilometr (Wilga TTS, głos Marta).
 */

export type InflectionCase = 'gen' | 'acc' | 'loc' | 'inst';

interface CaseForms {
  gen: string;
  acc: string;
  loc: string;
  inst: string;
}

const f = (gen: string, acc: string, loc: string, inst: string): CaseForms => ({
  gen,
  acc,
  loc,
  inst,
});

/** Słownik form pełnych (wielowyrazowych) i jednowyrazowych dla najczęstszych polskich przystanków. */
const EXACT_PHRASES: Record<string, CaseForms> = {
  // Wrocław
  'psie pole': f('Psiego Pola', 'Psie Pole', 'Psim Polu', 'Psim Polem'),
  'nowy dwór': f('Nowego Dworu', 'Nowy Dwór', 'Nowym Dworze', 'Nowym Dworem'),
  'stare miasto': f('Starego Miasta', 'Stare Miasto', 'Starym Mieście', 'Starym Miastem'),
  'plac grunwaldzki': f('Placu Grunwaldzkiego', 'Plac Grunwaldzki', 'Placu Grunwaldzkim', 'Placem Grunwaldzkim'),
  'plac dominikański': f('Placu Dominikańskiego', 'Plac Dominikański', 'Placu Dominikańskim', 'Placem Dominikańskim'),
  'plac wolności': f('Placu Wolności', 'Plac Wolności', 'Placu Wolności', 'Placem Wolności'),
  'plac strzegomski': f('Placu Strzegomskiego', 'Plac Strzegomski', 'Placu Strzegomskim', 'Placem Strzegomskim'),
  'galeria dominikańska': f('Galerii Dominikańskiej', 'Galerię Dominikańską', 'Galerii Dominikańskiej', 'Galerią Dominikańską'),
  'hala stulecia': f('Hali Stulecia', 'Halę Stulecia', 'Hali Stulecia', 'Halą Stulecia'),
  'dworzec główny': f('Dworca Głównego', 'Dworzec Główny', 'Dworcu Głównym', 'Dworcem Głównym'),
  'dworzec autobusowy': f('Dworca Autobusowego', 'Dworzec Autobusowy', 'Dworcu Autobusowym', 'Dworcem Autobusowym'),
  'dworzec nadodrze': f('Dworca Nadodrze', 'Dworzec Nadodrze', 'Dworcu Nadodrze', 'Dworcem Nadodrze'),
  'uniwersytet ekonomiczny': f('Uniwersytetu Ekonomicznego', 'Uniwersytet Ekonomiczny', 'Uniwersytecie Ekonomicznym', 'Uniwersytetem Ekonomicznym'),
  'wrocław główny': f('Wrocławia Głównego', 'Wrocław Główny', 'Wrocławiu Głównym', 'Wrocławiem Głównym'),
  'park południowy': f('Parku Południowego', 'Park Południowy', 'Parku Południowym', 'Parkiem Południowym'),
  'park szczytnicki': f('Parku Szczytnickiego', 'Park Szczytnicki', 'Parku Szczytnickim', 'Parkiem Szczytnickim'),
  'most grunwaldzki': f('Mostu Grunwaldzkiego', 'Most Grunwaldzki', 'Moście Grunwaldzkim', 'Mostem Grunwaldzkim'),
  'zajezdnia borek': f('Zajezdni Borek', 'Zajezdnię Borek', 'Zajezdni Borek', 'Zajezdnią Borek'),
  'pętla krzyki': f('Pętli Krzyki', 'Pętlę Krzyki', 'Pętli Krzyki', 'Pętlą Krzyki'),
  'szpital wojskowy': f('Szpitala Wojskowego', 'Szpital Wojskowy', 'Szpitalu Wojskowym', 'Szpitalem Wojskowym'),
  'arkady capitol': f('Arkad Capitol', 'Arkady Capitol', 'Arkadach Capitol', 'Arkadami Capitol'),

  // Katowice i GZM
  'katowice sądowa': f('Katowic Sądowej', 'Katowice Sądową', 'Katowicach Sądowej', 'Katowicami Sądową'),
  'katowice sokolska': f('Katowic Sokolskiej', 'Katowice Sokolską', 'Katowicach Sokolskiej', 'Katowicami Sokolską'),
  'katowice rynek': f('Katowic Rynku', 'Katowice Rynek', 'Katowicach Rynku', 'Katowicami Rynkiem'),
  'katowice dworzec': f('Katowic Dworca', 'Katowice Dworzec', 'Katowicach Dworcu', 'Katowicami Dworcem'),
  'gołonóg zajezdnia': f('Gołonoga Zajezdni', 'Gołonóg Zajezdnię', 'Gołonogu Zajezdni', 'Gołonogiem Zajezdnią'),
  'dąbrowa górnicza': f('Dąbrowy Górniczej', 'Dąbrowę Górniczą', 'Dąbrowie Górniczej', 'Dąbrową Górniczą'),
  'aleja róż': f('Alei Róż', 'Aleję Róż', 'Alei Róż', 'Aleją Róż'),
  'stadion śląski': f('Stadionu Śląskiego', 'Stadion Śląski', 'Stadionie Śląskim', 'Stadionem Śląskim'),
  'tarnowskie góry': f('Tarnowskich Gór', 'Tarnowskie Góry', 'Tarnowskich Górach', 'Tarnowskimi Górami'),
  'park śląski': f('Parku Śląskiego', 'Park Śląski', 'Parku Śląskim', 'Parkiem Śląskim'),

  // Warszawa
  'nowy świat': f('Nowego Światu', 'Nowy Świat', 'Nowym Świecie', 'Nowym Światem'),
  'krakowskie przedmieście': f('Krakowskiego Przedmieścia', 'Krakowskie Przedmieście', 'Krakowskim Przedmieściu', 'Krakowskim Przedmieściem'),
  'rondo onz': f('Ronda ONZ', 'Rondo ONZ', 'Rondzie ONZ', 'Rondem ONZ'),
  'rondo dmowskiego': f('Ronda Dmowskiego', 'Rondo Dmowskiego', 'Rondzie Dmowskiego', 'Rondem Dmowskiego'),
  'rondo daszyńskiego': f('Ronda Daszyńskiego', 'Rondo Daszyńskiego', 'Rondzie Daszyńskiego', 'Rondem Daszyńskiego'),
  'rondo radosława': f('Ronda Radosława', 'Rondo Radosława', 'Rondzie Radosława', 'Rondem Radosława'),
  'rondo waszyngtona': f('Ronda Waszyngtona', 'Rondo Waszyngtona', 'Rondzie Waszyngtona', 'Rondem Waszyngtona'),
  'rondo starzyńskiego': f('Ronda Starzyńskiego', 'Rondo Starzyńskiego', 'Rondzie Starzyńskiego', 'Rondem Starzyńskiego'),
  'dworzec centralny': f('Dworca Centralnego', 'Dworzec Centralny', 'Dworcu Centralnym', 'Dworcem Centralnym'),
  'dworzec wileński': f('Dworca Wileńskiego', 'Dworzec Wileński', 'Dworcu Wileńskim', 'Dworcem Wileńskim'),
  'dworzec wschodni': f('Dworca Wschodniego', 'Dworzec Wschodni', 'Dworcu Wschodnim', 'Dworcem Wschodnim'),
  'dworzec zachodni': f('Dworca Zachodniego', 'Dworzec Zachodni', 'Dworcu Zachodnim', 'Dworcem Zachodnim'),
  'dworzec gdański': f('Dworca Gdańskiego', 'Dworzec Gdański', 'Dworcu Gdańskim', 'Dworcem Gdańskim'),
  'plac bankowy': f('Placu Bankowego', 'Plac Bankowy', 'Placu Bankowym', 'Placem Bankowym'),
  'plac konstytucji': f('Placu Konstytucji', 'Plac Konstytucji', 'Placu Konstytucji', 'Placem Konstytucji'),
  'plac na rozdrożu': f('Placu na Rozdrożu', 'Plac na Rozdrożu', 'Placu na Rozdrożu', 'Placem na Rozdrożu'),
  'plac narutowicza': f('Placu Narutowicza', 'Plac Narutowicza', 'Placu Narutowicza', 'Placem Narutowicza'),
  'plac zawiszy': f('Placu Zawiszy', 'Plac Zawiszy', 'Placu Zawiszy', 'Placem Zawiszy'),
  'plac szembeka': f('Placu Szembeka', 'Plac Szembeka', 'Placu Szembeka', 'Placem Szembeka'),
  'metro młociny': f('Metra Młociny', 'Metro Młociny', 'Metrze Młociny', 'Metrem Młociny'),
  'metro świętokrzyska': f('Metra Świętokrzyska', 'Metro Świętokrzyska', 'Metrze Świętokrzyska', 'Metrem Świętokrzyska'),
  'metro politechnika': f('Metra Politechnika', 'Metro Politechnika', 'Metrze Politechnika', 'Metrem Politechnika'),
  'metro wilanowska': f('Metra Wilanowska', 'Metro Wilanowska', 'Metrze Wilanowska', 'Metrem Wilanowska'),
  'pge narodowy': f('PGE Narodowego', 'PGE Narodowy', 'PGE Narodowym', 'PGE Narodowym'),
  'złote tarasy': f('Złotych Tarasów', 'Złote Tarasy', 'Złotych Tarasach', 'Złotymi Tarasami'),

  // Kraków
  'nowa huta': f('Nowej Huty', 'Nową Hutę', 'Nowej Hucie', 'Nową Hutą'),
  'krowodrza górka': f('Krowodrzy Górki', 'Krowodrzę Górkę', 'Krowodrzy Górce', 'Krowodrzą Górką'),
  'czerwone maki': f('Czerwonych Maków', 'Czerwone Maki', 'Czerwonych Makach', 'Czerwonymi Makami'),
  'bronowice małe': f('Bronowic Małych', 'Bronowice Małe', 'Bronowicach Małych', 'Bronowicami Małymi'),
  'nowy kleparz': f('Nowego Kleparza', 'Nowy Kleparz', 'Nowym Kleparzu', 'Nowym Kleparzem'),
  'stary kleparz': f('Starego Kleparza', 'Stary Kleparz', 'Starym Kleparzu', 'Starym Kleparzem'),
  'borek fałęcki': f('Borku Fałęckiego', 'Borek Fałęcki', 'Borku Fałęckim', 'Borkiem Fałęckim'),
  'muzeum narodowe': f('Muzeum Narodowego', 'Muzeum Narodowe', 'Muzeum Narodowym', 'Muzeum Narodowym'),
  'teatr słowackiego': f('Teatru Słowackiego', 'Teatr Słowackiego', 'Teatrze Słowackiego', 'Teatrem Słowackiego'),
  'rondo mogilskie': f('Ronda Mogilskiego', 'Rondo Mogilskie', 'Rondzie Mogilskim', 'Rondem Mogilskim'),
  'rondo grunwaldzkie': f('Ronda Grunwaldzkiego', 'Rondo Grunwaldzkie', 'Rondzie Grunwaldzkim', 'Rondem Grunwaldzkim'),
  'rondo grzegórzeckie': f('Ronda Grzegórzeckiego', 'Rondo Grzegórzeckie', 'Rondzie Grzegórzeckim', 'Rondem Grzegórzeckim'),
  'rondo czyżyńskie': f('Ronda Czyżyńskiego', 'Rondo Czyżyńskie', 'Rondzie Czyżyńskim', 'Rondem Czyżyńskim'),
  'rondo kocmyrzowskie': f('Ronda Kocmyrzowskiego', 'Rondo Kocmyrzowskie', 'Rondzie Kocmyrzowskim', 'Rondem Kocmyrzowskim'),
  'rondo matecznego': f('Ronda Matecznego', 'Rondo Matecznego', 'Rondzie Matecznego', 'Rondem Matecznego'),

  // Poznań
  'poznań główny': f('Poznania Głównego', 'Poznań Główny', 'Poznaniu Głównym', 'Poznaniem Głównym'),
  'osiedle sobieskiego': f('Osiedla Sobieskiego', 'Osiedle Sobieskiego', 'Osiedlu Sobieskiego', 'Osiedlem Sobieskiego'),
  'os. sobieskiego': f('Osiedla Sobieskiego', 'Osiedle Sobieskiego', 'Osiedlu Sobieskiego', 'Osiedlem Sobieskiego'),
  'osiedle tysiąclecia': f('Osiedla Tysiąclecia', 'Osiedle Tysiąclecia', 'Osiedlu Tysiąclecia', 'Osiedlem Tysiąclecia'),
  'rondo kaponiera': f('Ronda Kaponiera', 'Rondo Kaponiera', 'Rondzie Kaponiera', 'Rondem Kaponiera'),
  'rondo rataje': f('Ronda Rataje', 'Rondo Rataje', 'Rondzie Rataje', 'Rondem Rataje'),
  'rondo śródka': f('Ronda Śródka', 'Rondo Śródka', 'Rondzie Śródka', 'Rondem Śródka'),
  'rondo starołęka': f('Ronda Starołęka', 'Rondo Starołęka', 'Rondzie Starołęka', 'Rondem Starołęka'),
  'most teatralny': f('Mostu Teatralnego', 'Most Teatralny', 'Moście Teatralnym', 'Mostem Teatralnym'),
  'park wilsona': f('Parku Wilsona', 'Park Wilsona', 'Parku Wilsona', 'Parkiem Wilsona'),

  // Trójmiasto
  'gdańsk główny': f('Gdańska Głównego', 'Gdańsk Główny', 'Gdańsku Głównym', 'Gdańskiem Głównym'),
  'gdynia główna': f('Gdyni Głównej', 'Gdynię Główną', 'Gdyni Głównej', 'Gdynią Główną'),
  'brama wyżynna': f('Bramy Wyżynnej', 'Bramę Wyżynną', 'Bramie Wyżynnej', 'Bramą Wyżynną'),
  'brama żuławska': f('Bramy Żuławskiej', 'Bramę Żuławską', 'Bramie Żuławskiej', 'Bramą Żuławską'),
  'brama oliwska': f('Bramy Oliwskiej', 'Bramę Oliwską', 'Bramie Oliwskiej', 'Bramą Oliwską'),
  'obłuże centrum': f('Obłuża Centrum', 'Obłuże Centrum', 'Obłużu Centrum', 'Obłużem Centrum'),

  // Łódź
  'łódź fabryczna': f('Łodzi Fabrycznej', 'Łódź Fabryczną', 'Łodzi Fabrycznej', 'Łodzią Fabryczną'),
  'łódź kaliska': f('Łodzi Kaliskiej', 'Łódź Kaliską', 'Łodzi Kaliskiej', 'Łodzią Kaliską'),
  'łódź widzew': f('Łodzi Widzewa', 'Łódź Widzew', 'Łodzi Widzewie', 'Łodzią Widzewem'),
  'łódź żabieniec': f('Łodzi Żabieńca', 'Łódź Żabieniec', 'Łodzi Żabieńcu', 'Łodzią Żabieńcem'),
  'łódź chojny': f('Łodzi Chojen', 'Łódź Chojny', 'Łodzi Chojnach', 'Łodzią Chojnami'),
  'plac niepodległości': f('Placu Niepodległości', 'Plac Niepodległości', 'Placu Niepodległości', 'Placem Niepodległości'),
  'rondo solidarności': f('Ronda Solidarności', 'Rondo Solidarności', 'Rondzie Solidarności', 'Rondem Solidarności'),
  'rondo inwalidów': f('Ronda Inwalidów', 'Rondo Inwalidów', 'Rondzie Inwalidów', 'Rondem Inwalidów'),
};

const SINGLE_WORDS: Record<string, CaseForms> = {
  // Miasta
  'wrocław': f('Wrocławia', 'Wrocław', 'Wrocławiu', 'Wrocławiem'),
  'katowice': f('Katowic', 'Katowice', 'Katowicach', 'Katowicami'),
  'gdańsk': f('Gdańska', 'Gdańsk', 'Gdańsku', 'Gdańskiem'),
  'gdynia': f('Gdyni', 'Gdynię', 'Gdyni', 'Gdynią'),
  'sopot': f('Sopotu', 'Sopot', 'Sopocie', 'Sopotem'),
  'warszawa': f('Warszawy', 'Warszawę', 'Warszawie', 'Warszawą'),
  'kraków': f('Krakowa', 'Kraków', 'Krakowie', 'Krakowem'),
  'poznań': f('Poznania', 'Poznań', 'Poznaniu', 'Poznaniem'),
  'łódź': f('Łodzi', 'Łódź', 'Łodzi', 'Łodzią'),
  'gliwice': f('Gliwic', 'Gliwice', 'Gliwicach', 'Gliwicami'),
  'bytom': f('Bytomia', 'Bytom', 'Bytomiu', 'Bytomiem'),
  'chorzów': f('Chorzowa', 'Chorzów', 'Chorzowie', 'Chorzowem'),
  'sosnowiec': f('Sosnowca', 'Sosnowiec', 'Sosnowcu', 'Sosnowcem'),
  'zabrze': f('Zabrza', 'Zabrze', 'Zabrzu', 'Zabrzem'),
  'tychy': f('Tychów', 'Tychy', 'Tychach', 'Tychami'),
  'będzin': f('Będzina', 'Będzin', 'Będzinie', 'Będzinem'),
  'mikołów': f('Mikołowa', 'Mikołów', 'Mikołowie', 'Mikołowem'),

  // Dzielnice i osiedla
  'biskupin': f('Biskupina', 'Biskupin', 'Biskupinie', 'Biskupinem'),
  'sępolno': f('Sępolna', 'Sępolno', 'Sępolnie', 'Sępolnem'),
  'krzyki': f('Krzyków', 'Krzyki', 'Krzykach', 'Krzykami'),
  'leśnica': f('Leśnicy', 'Leśnicę', 'Leśnicy', 'Leśnicą'),
  'oporów': f('Oporowa', 'Oporów', 'Oporowie', 'Oporowem'),
  'gołonóg': f('Gołonoga', 'Gołonóg', 'Gołonogu', 'Gołonogiem'),
  'brynów': f('Brynowa', 'Brynów', 'Brynowie', 'Brynowem'),
  'ligota': f('Ligoty', 'Ligotę', 'Ligocie', 'Ligotą'),
  'zawodzie': f('Zawodzia', 'Zawodzie', 'Zawodziu', 'Zawodziem'),
  'mokotów': f('Mokotowa', 'Mokotów', 'Mokotowie', 'Mokotowem'),
  'ursynów': f('Ursynowa', 'Ursynów', 'Ursynowie', 'Ursynowem'),
  'żoliborz': f('Żoliborza', 'Żoliborz', 'Żoliborzu', 'Żoliborzem'),
  'wilanów': f('Wilanowa', 'Wilanów', 'Wilanowie', 'Wilanowem'),
  'praga': f('Pragi', 'Pragę', 'Pradze', 'Pragą'),
  'wola': f('Woli', 'Wolę', 'Woli', 'Wolą'),
  'ochota': f('Ochoty', 'Ochotę', 'Ochocie', 'Ochotą'),
  'bemowo': f('Bemowa', 'Bemowo', 'Bemowie', 'Bemowem'),
  'bielany': f('Bielan', 'Bielany', 'Bielanach', 'Bielanami'),
  'targówek': f('Targówka', 'Targówek', 'Targówku', 'Targówkiem'),
  'bronowice': f('Bronowic', 'Bronowice', 'Bronowicach', 'Bronowicami'),
  'łagiewniki': f('Łagiewnik', 'Łagiewniki', 'Łagiewnikach', 'Łagiewnikami'),
  'podgórze': f('Podgórza', 'Podgórze', 'Podgórzu', 'Podgórzem'),
  'rataje': f('Rataj', 'Rataje', 'Ratajach', 'Ratajami'),
  'piątkowo': f('Piątkowa', 'Piątkowo', 'Piątkowie', 'Piątkowem'),
  'ogrody': f('Ogrodów', 'Ogrody', 'Ogrodach', 'Ogrodami'),
  'franowo': f('Franowa', 'Franowo', 'Franowie', 'Franowem'),
  'wrzeszcz': f('Wrzeszcza', 'Wrzeszcz', 'Wrzeszczu', 'Wrzeszczem'),
  'oliwa': f('Oliwy', 'Oliwę', 'Oliwie', 'Oliwą'),
  'orunia': f('Oruni', 'Orunię', 'Oruni', 'Orunią'),
  'retkinia': f('Retkini', 'Retkinię', 'Retkini', 'Retkinią'),
  'widzew': f('Widzewa', 'Widzew', 'Widzewie', 'Widzewem'),
  'bałuty': f('Bałut', 'Bałuty', 'Bałutach', 'Bałutami'),
  'teofilów': f('Teofilowa', 'Teofilów', 'Teofilowie', 'Teofilowem'),
  'chojny': f('Chojen', 'Chojny', 'Chojnach', 'Chojnami'),

  // Obiekty i rzeczowniki pospolite w nazwach przystanków
  'rynek': f('Rynku', 'Rynek', 'Rynku', 'Rynkiem'),
  'dworzec': f('Dworca', 'Dworzec', 'Dworcu', 'Dworcem'),
  'plac': f('Placu', 'Plac', 'Placu', 'Placem'),
  'rondo': f('Ronda', 'Rondo', 'Rondzie', 'Rondem'),
  'galeria': f('Galerii', 'Galerię', 'Galerii', 'Galerią'),
  'hala': f('Hali', 'Halę', 'Hali', 'Halą'),
  'stadion': f('Stadionu', 'Stadion', 'Stadionie', 'Stadionem'),
  'spodek': f('Spodka', 'Spodek', 'Spodku', 'Spodkiem'),
  'politechnika': f('Politechniki', 'Politechnikę', 'Politechnice', 'Politechniką'),
  'uniwersytet': f('Uniwersytetu', 'Uniwersytet', 'Uniwersytecie', 'Uniwersytetem'),
  'szpital': f('Szpitala', 'Szpital', 'Szpitalu', 'Szpitalem'),
  'osiedle': f('Osiedla', 'Osiedle', 'Osiedlu', 'Osiedlem'),
  'zajezdnia': f('Zajezdni', 'Zajezdnię', 'Zajezdni', 'Zajezdnią'),
  'pętla': f('Pętli', 'Pętlę', 'Pętli', 'Pętlą'),
  'park': f('Parku', 'Park', 'Parku', 'Parkiem'),
  'most': f('Mostu', 'Most', 'Moście', 'Mostem'),
  'metro': f('Metra', 'Metro', 'Metrze', 'Metrem'),
  'aleja': f('Alei', 'Aleję', 'Alei', 'Aleją'),
  'brama': f('Bramy', 'Bramę', 'Bramie', 'Bramą'),
  'teatr': f('Teatru', 'Teatr', 'Teatrze', 'Teatrem'),
  'opera': f('Opery', 'Operę', 'Operze', 'Operą'),
  'szkoła': f('Szkoły', 'Szkołę', 'Szkole', 'Szkołą'),
  'centrum': f('Centrum', 'Centrum', 'Centrum', 'Centrum'),
  'muzeum': f('Muzeum', 'Muzeum', 'Muzeum', 'Muzeum'),
};

const INDECLINABLE_WORDS = new Set([
  'centrum', 'muzeum', 'onz', 'pkp', 'pks', 'pkm', 'mpk', 'skm', 'ska', 'wkd',
  'pge', 'fat', 'nospr', 'awf', 'agh', 'p+r', 'pr', 'capitol', 'jubilat', 'borek',
]);

// Przymiotniki zenskie na -ka/-ga/-ra/-la/-na/-ta itp., ktore w zwyklym morfo
// wpadlyby w rzeczowniki na -a (np. "Wielka" -> "Wielkiej", nie "Wielke").
const KNOWN_FEM_ADJ = new Set([
  'biała', 'boczna', 'bracka', 'bystra', 'chłodna', 'cicha', 'ciepła', 'czarna',
  'czerwona', 'czysta', 'długa', 'dobra', 'dolna', 'dzika', 'głęboka', 'główna',
  'górna', 'graniczna', 'jasna', 'kamienna', 'krótka', 'krzywa', 'leśna', 'mała',
  'niska', 'nowa', 'okrężna', 'ostra', 'piękna', 'polna', 'poprzeczna', 'prosta',
  'pusta', 'różana', 'szeroka', 'ślężna', 'słoneczna', 'spokojna', 'średnia',
  'stara', 'sucha', 'wąska', 'wielka', 'wysoka', 'zielona', 'zimna', 'złota',
]);

// Naglowki typow miejsc, po ktorych nazwisko lub rzeczownik w dopelniaczu
// (np. "Rondo Reagana", "Aleja Hallera") ma pozostac bez ponownej odmiany.
const HEAD_NOUN_WORDS = new Set([
  'rondo', 'plac', 'pl.', 'most', 'aleja', 'al.', 'ulica', 'ul.', 'park',
  'skwer', 'dworzec', 'zajezdnia', 'pętla', 'osiedle', 'os.', 'metro',
  'szpital', 'uniwersytet', 'galeria', 'hala', 'teatr', 'stadion',
]);

const TAIL_ADJECTIVE_RE =
  /(?:ski|cki|(?<!s)zki|dzki|ński|wski|owy|ewy|ska|cka|zka|dzka|ńska|wska|owa|ewa|główny|główna|główne|mały|mała|małe|wielki|wielka|wielkie|nowy|nowa|nowe|stary|stara|stare|dolny|dolna|dolne|górny|górna|górne|północny|północna|południowy|południowa|wschodni|wschodnia|zachodni|zachodnia|środkowy|środkowa|centralny|centralna|fabryczna|kaliska|wojskowy|ekonomiczny|narodowy|narodowe|teatralny|wyżynna|żuławska|oliwska)$/i;

const GENITIVE_TAIL_RE =
  /(?:ego|ej|ów|ow|i|y|a)$/i;

function applyCase(src: string, out: string): string {
  if (/^[A-ZĄĆĘŁŃÓŚŹŻ]{2,}$/.test(src)) return out.toUpperCase();
  if (/^[A-ZĄĆĘŁŃÓŚŹŻ]/.test(src)) return out[0].toUpperCase() + out.slice(1);
  return out.toLowerCase();
}

function inflectWordMorph(word: string, target: InflectionCase): string {
  if (!/^[a-ząćęłńóśźż]+$/i.test(word)) return word;
  const lower = word.toLowerCase();
  if (INDECLINABLE_WORDS.has(lower)) return word;
  const known = SINGLE_WORDS[lower];
  if (known) return applyCase(word, known[target]);

  // Przymiotniki męskie i żeńskie (bez patronow na -szki, np. Kościuszki)
  if (/(?:ski|cki|(?<!s)zki|dzki|ński|wski|owy|ewy|ny|wy|ly|ry|ty|dy|my|py|sy|zy|cy)$/i.test(word)) {
    if (target === 'gen') return /i$/i.test(word) ? `${word}ego` : `${word.slice(0, -1)}ego`;
    if (target === 'loc' || target === 'inst') return /i$/i.test(word) ? `${word}m` : `${word.slice(0, -1)}ym`;
    return word;
  }
  if (
    KNOWN_FEM_ADJ.has(lower) ||
    /(?:ska|cka|zka|dzka|ńska|wska|owa|ewa|na|wa|la|ra|ta|da)$/i.test(word)
  ) {
    const stem = word.slice(0, -1);
    if (target === 'gen' || target === 'loc') return /[kg]a$/i.test(word) ? `${stem}iej` : `${stem}ej`;
    if (target === 'acc' || target === 'inst') return `${stem}ą`;
  }
  // Rzeczowniki na -a
  if (/a$/i.test(word) && word.length > 3) {
    const stem = word.slice(0, -1);
    if (target === 'gen') return /[kg]a$/i.test(word) ? `${stem}i` : /ia$/i.test(word) ? `${stem}i` : `${stem}y`;
    if (target === 'acc') return `${stem}ę`;
    if (target === 'inst') return `${stem}ą`;
    if (target === 'loc') return /[kg]a$/i.test(word) ? `${stem}e` : `${stem}ie`;
  }
  // Rzeczowniki nijakie na -o
  if (/o$/i.test(word) && word.length > 3) {
    const stem = word.slice(0, -1);
    if (target === 'gen') return `${stem}a`;
    if (target === 'loc') return `${stem}ie`;
    if (target === 'inst') return `${stem}em`;
    return word;
  }
  return word;
}

/** Odmienia nazwę przystanku (1, 2 lub 3+ wyrazową) do wybranego przypadku. */
export function inflectStopName(raw: string, targetCase: InflectionCase): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();

  const exact = EXACT_PHRASES[lower];
  if (exact) return applyCase(clean, exact[targetCase]);

  const words = clean.split(/\s+/);
  // Sprawdź czy nazwa zaczyna się od znanego dwuwyrazowego prefiksu (np. "Dąbrowa Górnicza Aleja Róż").
  if (words.length >= 3) {
    const head2 = words.slice(0, 2).join(' ').toLowerCase();
    if (EXACT_PHRASES[head2]) {
      const rest = inflectStopName(words.slice(2).join(' '), targetCase);
      return `${applyCase(words[0], EXACT_PHRASES[head2][targetCase])} ${rest}`;
    }
    const tail2 = words.slice(1).join(' ').toLowerCase();
    if (EXACT_PHRASES[tail2]) {
      const head = inflectWordMorph(words[0], targetCase);
      return `${head} ${applyCase(words[1], EXACT_PHRASES[tail2][targetCase])}`;
    }
  }

  // Naglowek typu "Rondo Reagana", "Aleja Hallera", "Rondo Powstancow Slaskich":
  // jesli drugi wyraz nie jest przymiotnikiem (np. jest patronem w dopelniaczu),
  // odmieniamy wylacznie naglowek, zeby uniknac form typu "Rondzie Reaganie".
  if (words.length >= 2 && HEAD_NOUN_WORDS.has(words[0].toLowerCase())) {
    const second = words[1];
    const secondLower = second.toLowerCase();
    const looksLikeModifier =
      TAIL_ADJECTIVE_RE.test(secondLower) ||
      KNOWN_FEM_ADJ.has(secondLower) ||
      Boolean(SINGLE_WORDS[secondLower] && !/^(?:polska|warszawa|kraków)$/i.test(secondLower));
    if (!looksLikeModifier && GENITIVE_TAIL_RE.test(secondLower)) {
      const head = inflectWordMorph(words[0], targetCase);
      return [head, ...words.slice(1)].join(' ');
    }
  }

  return words.map((w) => inflectWordMorph(w, targetCase)).join(' ');
}

/**
 * Wykrywa nazwy stacji rowerów miejskich zawierające wyłącznie nazwę systemu (i opcjonalny numer),
 * bez nazwy miejsca (np. "Metrorower", "Metrorower #27669", "WRM #65012", "Veturilo 9412").
 */
export function isBareBikeSystemName(raw?: string | null): boolean {
  if (!raw) return false;
  const clean = raw.replace(/\s+/g, ' ').trim();
  return /^(?:metrorower|wrm|veturilo|mevo|nextbike|lrm|rowelo)(?:\s+(?:nr\.?|numer|#)?\s*\d{1,6})?$/i.test(clean);
}

export interface InflectedPoiSpec {
  label: string;
  category: string;
  salience: number;
  before: string;
  at: string;
  ahead: string;
}

const EXTRA_POI_SPECS: Array<{ pattern: RegExp } & InflectedPoiSpec> = [
  { pattern: /\bcarrefour\s+express\b/i, label: 'Carrefour Express', category: 'supermarket', salience: 86, before: 'za Carrefourem', at: 'przy Carrefourze', ahead: 'do Carrefoura' },
  { pattern: /\bauchan\s+direct\b/i, label: 'Auchan', category: 'supermarket', salience: 88, before: 'za Auchan', at: 'przy Auchan', ahead: 'do Auchan' },
  { pattern: /\baction\b/i, label: 'Action', category: 'shop', salience: 80, before: 'za sklepem Action', at: 'przy sklepie Action', ahead: 'do sklepu Action' },
  { pattern: /\btedi\b/i, label: 'TEDi', category: 'shop', salience: 78, before: 'za sklepem Tedi', at: 'przy sklepie Tedi', ahead: 'do sklepu Tedi' },
  { pattern: /\bdealz\b/i, label: 'Dealz', category: 'shop', salience: 78, before: 'za sklepem Dealz', at: 'przy sklepie Dealz', ahead: 'do sklepu Dealz' },
  { pattern: /\bmedia\s*expert\b/i, label: 'Media Expert', category: 'shop', salience: 86, before: 'za Media Expert', at: 'przy Media Expert', ahead: 'do Media Expert' },
  { pattern: /\brtv\s+euro\s+agd\b/i, label: 'RTV Euro AGD', category: 'shop', salience: 84, before: 'za sklepem Euro', at: 'przy sklepie Euro', ahead: 'do sklepu Euro' },
  { pattern: /\bjysk\b/i, label: 'JYSK', category: 'shop', salience: 84, before: 'za sklepem Jysk', at: 'przy sklepie Jysk', ahead: 'do sklepu Jysk' },
  { pattern: /\bmerkur\b|\blm\b/i, label: 'Leroy Merlin', category: 'shop', salience: 82, before: 'za Leroy Merlin', at: 'przy Leroy Merlin', ahead: 'do Leroy Merlin' },
  { pattern: /\burząd\s+miasta\b/i, label: 'Urząd Miasta', category: 'civic', salience: 90, before: 'za Urzędem Miasta', at: 'przy Urzędzie Miasta', ahead: 'do Urzędu Miasta' },
  { pattern: /\burząd\s+dzielnicy\b/i, label: 'Urząd Dzielnicy', category: 'civic', salience: 88, before: 'za Urzędem Dzielnicy', at: 'przy Urzędzie Dzielnicy', ahead: 'do Urzędu Dzielnicy' },
  { pattern: /\burząd\s+skarbowy\b/i, label: 'Urząd Skarbowy', category: 'civic', salience: 86, before: 'za Urzędem Skarbowym', at: 'przy Urzędzie Skarbowym', ahead: 'do Urzędu Skarbowego' },
  { pattern: /\bsąd\s+rejonowy\b/i, label: 'Sąd Rejonowy', category: 'civic', salience: 88, before: 'za Sądem Rejonowym', at: 'przy Sądzie Rejonowym', ahead: 'do Sądu Rejonowego' },
  { pattern: /\bsąd\s+okręgowy\b/i, label: 'Sąd Okręgowy', category: 'civic', salience: 88, before: 'za Sądem Okręgowym', at: 'przy Sądzie Okręgowym', ahead: 'do Sądu Okręgowego' },
  { pattern: /\bbiblioteka\b/i, label: 'Biblioteka', category: 'culture', salience: 80, before: 'za biblioteką', at: 'przy bibliotece', ahead: 'do biblioteki' },
  { pattern: /\bpolitechnika\s+wrocławska\b/i, label: 'Politechnika Wrocławska', category: 'university', salience: 92, before: 'za Politechniką Wrocławską', at: 'przy Politechnice Wrocławskiej', ahead: 'do Politechniki Wrocławskiej' },
  { pattern: /\bpolitechnika\s+warszawska\b/i, label: 'Politechnika Warszawska', category: 'university', salience: 92, before: 'za Politechniką Warszawską', at: 'przy Politechnice Warszawskiej', ahead: 'do Politechniki Warszawskiej' },
  { pattern: /\bpolitechnika\s+śląska\b/i, label: 'Politechnika Śląska', category: 'university', salience: 92, before: 'za Politechniką Śląską', at: 'przy Politechnice Śląskiej', ahead: 'do Politechniki Śląskiej' },
  { pattern: /\bpolitechnika\s+gdańska\b/i, label: 'Politechnika Gdańska', category: 'university', salience: 92, before: 'za Politechniką Gdańską', at: 'przy Politechnice Gdańskiej', ahead: 'do Politechniki Gdańskiej' },
  { pattern: /\buniwersytet\s+warszawski\b/i, label: 'Uniwersytet Warszawski', category: 'university', salience: 92, before: 'za Uniwersytetem Warszawskim', at: 'przy Uniwersytecie Warszawskim', ahead: 'do Uniwersytetu Warszawskiego' },
  { pattern: /\buniwersytet\s+jagielloński\b/i, label: 'Uniwersytet Jagielloński', category: 'university', salience: 92, before: 'za Uniwersytetem Jagiellońskim', at: 'przy Uniwersytecie Jagiellońskim', ahead: 'do Uniwersytetu Jagiellońskiego' },
  { pattern: /\buniwersytet\s+śląski\b/i, label: 'Uniwersytet Śląski', category: 'university', salience: 92, before: 'za Uniwersytetem Śląskim', at: 'przy Uniwersytecie Śląskim', ahead: 'do Uniwersytetu Śląskiego' },
  { pattern: /\buniwersytet\s+wrocławski\b/i, label: 'Uniwersytet Wrocławski', category: 'university', salience: 92, before: 'za Uniwersytetem Wrocławskim', at: 'przy Uniwersytecie Wrocławskim', ahead: 'do Uniwersytetu Wrocławskiego' },
  { pattern: /\buniwersytet\s+ekonomiczny\b/i, label: 'Uniwersytet Ekonomiczny', category: 'university', salience: 90, before: 'za Uniwersytetem Ekonomicznym', at: 'przy Uniwersytecie Ekonomicznym', ahead: 'do Uniwersytetu Ekonomicznego' },
  { pattern: /\bpałac\s+kultury\b/i, label: 'Pałac Kultury', category: 'landmark', salience: 98, before: 'za Pałacem Kultury', at: 'przy Pałacu Kultury', ahead: 'do Pałacu Kultury' },
  { pattern: /\bzoo\b|ogród\s+zoologiczny/i, label: 'ZOO', category: 'landmark', salience: 96, before: 'za zoo', at: 'przy zoo', ahead: 'do zoo' },
  { pattern: /\btauron\s+arena\b/i, label: 'Tauron Arena', category: 'landmark', salience: 96, before: 'za Tauron Areną', at: 'przy Tauron Arenie', ahead: 'do Tauron Areny' },
  { pattern: /\bergo\s+arena\b/i, label: 'Ergo Arena', category: 'landmark', salience: 96, before: 'za Ergo Areną', at: 'przy Ergo Arenie', ahead: 'do Ergo Areny' },
  { pattern: /\batlas\s+arena\b/i, label: 'Atlas Arena', category: 'landmark', salience: 96, before: 'za Atlas Areną', at: 'przy Atlas Arenie', ahead: 'do Atlas Areny' },
  { pattern: /\bmanufaktura\b/i, label: 'Manufaktura', category: 'mall', salience: 95, before: 'za Manufakturą', at: 'przy Manufakturze', ahead: 'do Manufaktury' },
  { pattern: /\bstary\s+browar\b/i, label: 'Stary Browar', category: 'mall', salience: 95, before: 'za Starym Browarem', at: 'przy Starym Browarze', ahead: 'do Starego Browaru' },
  { pattern: /\bposnania\b/i, label: 'Posnania', category: 'mall', salience: 95, before: 'za Posnanią', at: 'przy Posnanii', ahead: 'do Posnanii' },
  { pattern: /\bbaltic\s+hub\b|\bforum\s+gdańsk\b/i, label: 'Forum Gdańsk', category: 'mall', salience: 94, before: 'za Forum Gdańsk', at: 'przy Forum Gdańsk', ahead: 'do Forum Gdańsk' },
  { pattern: /\bbonarka\b/i, label: 'Bonarka', category: 'mall', salience: 94, before: 'za Bonarką', at: 'przy Bonarce', ahead: 'do Bonarki' },
  { pattern: /\bwroclavia\b/i, label: 'Wroclavia', category: 'mall', salience: 95, before: 'za Wroclavią', at: 'przy Wroclavii', ahead: 'do Wroclavii' },
  { pattern: /\bmagnolia\s+park\b/i, label: 'Magnolia Park', category: 'mall', salience: 95, before: 'za Magnolią Park', at: 'przy Magnolii Park', ahead: 'do Magnolii Park' },
  { pattern: /\bsilesia\s+city\s+center\b/i, label: 'Silesia City Center', category: 'mall', salience: 95, before: 'za Silesia City Center', at: 'przy Silesia City Center', ahead: 'do Silesia City Center' },
  { pattern: /\bszpital\s+wojskowy\b/i, label: 'Szpital Wojskowy', category: 'hospital', salience: 90, before: 'za Szpitalem Wojskowym', at: 'przy Szpitalu Wojskowym', ahead: 'do Szpitala Wojskowego' },
  { pattern: /\bszpital\s+kliniczny\b/i, label: 'Szpital Kliniczny', category: 'hospital', salience: 90, before: 'za Szpitalem Klinicznym', at: 'przy Szpitalu Klinicznym', ahead: 'do Szpitala Klinicznego' },
  { pattern: /\bpoczta\s+główna\b/i, label: 'Poczta Główna', category: 'post', salience: 88, before: 'za Pocztą Główną', at: 'przy Poczcie Głównej', ahead: 'do Poczty Głównej' },
];

/** Wyszukuje odmienioną frazę dla popularnych polskich POI (uczelnie, urzędy, areny, galerie, sieci). */
export function lookupInflectedPoi(raw: string): InflectedPoiSpec | null {
  for (const spec of EXTRA_POI_SPECS) {
    if (spec.pattern.test(raw)) {
      return {
        label: spec.label,
        category: spec.category,
        salience: spec.salience,
        before: spec.before,
        at: spec.at,
        ahead: spec.ahead,
      };
    }
  }
  return null;
}
