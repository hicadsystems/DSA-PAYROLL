set sql_safe_updates=0;
update dsa_hicaddata.hr_employees set location = 105 where taxed = 'Yes';
update dsa_hicaddata.hr_employees set Location = 106 
where empl_id
in 
('DSA/CIV/0409F-B',
'DSA/CIV/0405F-B',
'DSA/CIV/0386F-B',
'DSA/CIV/0388F-B',
'DSA/CIV/0412-B',
'DSA/CIV/0471-A',
'DSA/CIV/0470-B',
'DSA/CIV/0471-C',
'DSA/CIV/0414-C',
'DSA/CIV/0471-B',
'DSA/CIV/0410F-B',
'DSA/CIV/0413F-B',
'DSA/JNR/CIV/0061F',
'DSA/CIV/0414-B');

update dsa_hicaddata1.py_wkemployees set location = 105 where taxed = 'Yes';
update dsa_hicaddata1.py_wkemployees set Location = 106 
where empl_id
in 
('DSA/CIV/0409F-B',
'DSA/CIV/0405F-B',
'DSA/CIV/0386F-B',
'DSA/CIV/0388F-B',
'DSA/CIV/0412-B',
'DSA/CIV/0471-A',
'DSA/CIV/0470-B',
'DSA/CIV/0471-C',
'DSA/CIV/0414-C',
'DSA/CIV/0471-B',
'DSA/CIV/0410F-B',
'DSA/CIV/0413F-B',
'DSA/JNR/CIV/0061F',
'DSA/CIV/0414-B');
set sql_safe_updates=0;