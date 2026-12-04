"""Strict naming JSON with bounded, append-only closing-delimiter completion.

No strings, identifiers, commas, values or keys are inferred or rewritten. Raw
format failures remain visible in the returned evidence.
"""
import json,re

def parse_name_output(raw,known_keys,*,allow_manifest_metadata=False):
    text=raw.strip()
    if len(text)>256000:raise ValueError('name_output_too_large')
    stack=[];quoted=False;escaped=False
    for char in text:
        if quoted:
            if escaped:escaped=False
            elif char=='\\':escaped=True
            elif char=='"':quoted=False
        elif char=='"':quoted=True
        elif char in '{[':stack.append(char)
        elif char in '}]':
            if not stack or ('}'if stack.pop()=='{'else']')!=char:raise ValueError('unbalanced_name_output')
    if quoted or len(stack)>2:raise ValueError('incomplete_name_value_or_excessive_completion')
    suffix=''.join('}'if char=='{'else']'for char in reversed(stack))
    def unique(pairs):
        result={}
        for key,value in pairs:
            if key in result:raise ValueError('duplicate_name_output_key')
            result[key]=value
        return result
    value=json.loads(text+suffix,object_pairs_hook=unique)
    if not isinstance(value,dict)or not isinstance(value.get('bindings'),dict):raise ValueError('invalid_name_output_schema')
    for key,extra in value.items():
        if allow_manifest_metadata and key in {'virtualPath','summary'}:
            if not isinstance(extra,str)or len(extra)>1000:raise ValueError('invalid_name_output_metadata')
            if key=='virtualPath'and(not extra.startswith('src/')or not extra.endswith(('.js','.mjs'))or any(p in {'','..','.'}for p in extra.split('/'))or '\\'in extra):
                raise ValueError('invalid_name_output_virtual_path')
            continue
        if key!='bindings'and(key not in {'classes','ids','css_vars','keyframes','prop_renames','site_resolutions','css_prefixes'}or extra!={}):
            raise ValueError('unexpected_name_output_fields')
    for key,name in value['bindings'].items():
        if key not in known_keys:raise ValueError('unknown_name_output_key')
        if not isinstance(name,str)or not re.fullmatch(r'[A-Za-z_$][A-Za-z0-9_$]{0,79}',name):raise ValueError('invalid_name_output_identifier')
    return value['bindings'],{'raw_json_valid':not suffix,'appended_delimiters':suffix}
