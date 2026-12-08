-- NULL follows the vehicle's brand and body type. An empty array means All Cars only.
alter table public.vehicles add column public_filters text[];

-- Reviewed against the published fleet photos. Scope corrections to these units.
update public.vehicles set vehicle_type = 'sedan'
where vehicle_type = 'car' and id in (
  '23f6e84a-0a9c-48ce-985f-2e6ad31244a7', -- Audi A3 #001
  '6c12ea7e-7fed-4cab-891d-5d85709a24c7', -- Audi A4 #002
  '363c0189-45ba-4633-86ba-cae4400e7d2a', -- Audi A4 #158
  'cc3ea698-90ae-4cd5-a80a-10bd35bfd7c8', -- Audi A6 #385
  '38f61857-e39e-4569-a4a3-2f7cb754b270', -- Audi A6 #473
  '782ca0a3-e98b-472c-a409-9f86278bf84c', -- Audi A8L #YPS
  '1322452b-6d43-4330-8945-29b402441290', -- Benz C300 #418
  '0c6c47a0-cf6c-48e3-bef3-ec59464084d7', -- Benz CLS (AMG) 550 #224
  '57b61744-4647-4462-b9fe-5026fd6a0511', -- BMW 328I #004
  'e7df807f-2ee2-4867-ba4d-a571489b871c', -- BMW 330I #157
  'c8bd5489-c12e-4db8-b880-d763bdc69517', -- BMW 330XI #166
  '03117607-8944-42d5-a806-9875dfffd534', -- Cadillac ATS #780
  '18ee8f20-da3c-47d5-9540-39dde9f4ec29', -- Mercedes Benz C300 #677
  '65e49e2b-9700-4f53-a924-5081bf9cb364' -- Mercedes C300 #321
);

update public.vehicles set vehicle_type = 'suv'
where vehicle_type = 'car' and id = '790137a1-2b04-4169-9027-3a610a8f7d27'; -- Buick Encore #649
